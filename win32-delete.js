import { Buffer } from 'node:buffer';
import { readdir, lstat } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, resolve, toNamespacedPath } from 'node:path';
import { DeletionError } from './core.js';

const READ_ATTRIBUTES = 0x80;
const DELETE_ACCESS = 0x10000;
const SHARE_READ = 1; // deliberately deny WRITE and DELETE sharing
const OPEN_EXISTING = 3;
const BACKUP_SEMANTICS = 0x02000000;
const OPEN_REPARSE_POINT = 0x00200000;
const REPARSE_POINT = 0x400;
const DIRECTORY = 0x10;
const FileDispositionInfoEx = 21;
let bindings;

export async function win32Bindings(ffi) {
  if (bindings && !ffi) return bindings;
  if (process.platform !== 'win32') throw new DeletionError('UNSUPPORTED_PLATFORM', 'Windows handle-based removal required.');
  const library = (ffi ?? (await import('koffi')).default).load('kernel32.dll');
  const api = {
    create: library.func('__stdcall', 'CreateFileW', 'intptr', ['str16', 'uint', 'uint', 'void*', 'uint', 'uint', 'intptr']),
    information: library.func('__stdcall', 'GetFileInformationByHandle', 'int', ['intptr', 'void*']),
    finalPath: library.func('__stdcall', 'GetFinalPathNameByHandleW', 'uint', ['intptr', 'void*', 'uint', 'uint']),
    disposition: library.func('__stdcall', 'SetFileInformationByHandle', 'int', ['intptr', 'int', 'void*', 'uint']),
    close: library.func('__stdcall', 'CloseHandle', 'int', ['intptr']),
    error: library.func('__stdcall', 'GetLastError', 'uint', []),
  };
  if (!ffi) bindings = api;
  return api;
}

function failure(api, operation, path) {
  const errno = api.error();
  return new DeletionError(errno === 32 ? 'PATH_BUSY' : 'NATIVE_FILESYSTEM_ERROR', `${operation} failed (Win32 ${errno}): ${path}`);
}

function information(api, handle, path) {
  const data = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
  if (!api.information(handle, data)) throw failure(api, 'GetFileInformationByHandle', path);
  const buffer = Buffer.alloc(65536);
  const length = api.finalPath(handle, buffer, 32768, 0);
  if (!length || length >= 32768) throw failure(api, 'GetFinalPathNameByHandleW', path);
  let actual = buffer.toString('utf16le', 0, length * 2);
  if (actual.startsWith('\\\\?\\UNC\\')) actual = `\\\\${actual.slice(8)}`;
  else if (actual.startsWith('\\\\?\\')) actual = actual.slice(4);
  const attributes = data.readUInt32LE(0);
  if (attributes & REPARSE_POINT) throw new DeletionError('UNSAFE_SYMLINK', `Refusing a reparse point: ${path}`);
  if (resolve(actual).toLowerCase() !== resolve(path).toLowerCase()) throw new DeletionError('PATH_CHANGED', `A handle resolved to a different path: ${path}`);
  const directory = Boolean(attributes & DIRECTORY);
  if (!directory && data.readUInt32LE(40) > 1) throw new DeletionError('UNPROVEN_HARDLINK', `A session-owned file has additional hard links: ${path}`);
  return {
    id: `${data.readUInt32LE(28)}:${data.readUInt32LE(44)}:${data.readUInt32LE(48)}`,
    directory,
    bytes: data.readUInt32LE(32) * 4294967296 + data.readUInt32LE(36),
  };
}

function open(api, path, deletable, share = SHARE_READ) {
  const handle = api.create(toNamespacedPath(path), READ_ATTRIBUTES | (deletable ? DELETE_ACCESS : 0), share, null,
    OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT, 0);
  if (handle === -1 || handle === -1n) throw failure(api, 'CreateFileW', path);
  try { return { handle, path, ...information(api, handle, path) }; }
  catch (error) { api.close(handle); throw error; }
}

/** Read-only stable directory identity for a human-confirmed preview. */
export async function nativePathIdentity(path, { ffi } = {}) {
  const api = await win32Bindings(ffi);
  const held = open(api, path, false, 7);
  try { return held.id; } finally { api.close(held.handle); }
}

function within(root, path) {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel);
}

/**
 * Pin every ancestor and every descendant directory with no DELETE/WRITE
 * sharing. This closes the path-string ancestor/junction swap race. Remove
 * only already-opened objects by their handles, never by a re-resolved path.
 */
export async function lockOwnedTrees(targets, { ffi, maximumHandles = 8192 } = {}) {
  const api = await win32Bindings(ffi);
  const selected = targets.filter(Boolean);
  const targetNames = new Set(selected.map(target => resolve(target.path)));
  const nodes = new Map();
  const trees = new Map();
  const close = node => {
    if (node.handle === null) return;
    const handle = node.handle;
    node.handle = null;
    if (!api.close(handle)) throw failure(api, 'CloseHandle', node.path);
  };
  const get = path => {
    path = resolve(path);
    if (nodes.has(path)) return nodes.get(path);
    if (nodes.size >= maximumHandles) throw new DeletionError('SCAN_LIMIT', 'Too many storage entries to lock safely.');
    const node = open(api, path, targetNames.has(path));
    nodes.set(path, node);
    return node;
  };
  const release = () => {
    const errors = [];
    for (const node of [...nodes.values()].reverse()) try { close(node); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Native storage-lock release failed.');
  };
  try {
    for (const target of selected) {
      const path = resolve(target.path);
      const root = resolve(target.root);
      if (!isAbsolute(target.path) || !isAbsolute(target.root) || !within(root, path)) throw new DeletionError('UNSAFE_PATH', 'An owned root or its ancestor cannot be deleted.');
      const chain = [];
      for (let next = dirname(path);; next = dirname(next)) {
        chain.push(next);
        if (next === parse(next).root) break;
      }
      for (const ancestor of chain.reverse()) if (!get(ancestor).directory) throw new DeletionError('UNSAFE_PATH', 'A storage ancestor is not a directory.');
      if (trees.has(path)) continue;
      const rootNode = get(path);
      if (target.nativeIdentity && rootNode.id !== target.nativeIdentity) throw new DeletionError('PATH_CHANGED', 'The confirmed storage directory was replaced.');
      const inventory = [];
      const pending = [rootNode];
      while (pending.length) {
        const node = pending.pop();
        inventory.push(node);
        if (node.directory) {
          for (const name of await readdir(node.path)) {
            const child = join(node.path, name);
            // Children are deletion targets too; pin each before inspecting or
            // descending. OPEN_REPARSE_POINT never opens a link's destination.
            targetNames.add(child);
            const held = get(child);
            pending.push(held);
          }
        }
      }
      trees.set(path, { target, inventory, removed: false });
    }
  } catch (error) { release(); throw error; }
  return {
    async remove(target) {
      if (!target) return { files: 0, bytes: 0 };
      const tree = trees.get(resolve(target.path));
      if (!tree) throw new DeletionError('UNLOCKED_TARGET', 'Deletion target has no native lock inventory.');
      if (tree.removed) return { files: 0, bytes: 0 };
      let files = 0;
      let bytes = 0;
      for (const node of [...tree.inventory].reverse()) {
        if (node.handle === null) continue;
        const current = information(api, node.handle, node.path);
        if (current.id !== node.id) throw new DeletionError('PATH_CHANGED', 'Native storage identity changed.');
        // Win32 FileDispositionInfoEx: DELETE | POSIX | IGNORE_READONLY.
        // Keep no-delete sharing while issuing the deletion through OUR handle.
        const flags = Buffer.alloc(4);
        flags.writeUInt32LE(0x13);
        if (!api.disposition(node.handle, FileDispositionInfoEx, flags, flags.length)) throw failure(api, 'SetFileInformationByHandle', node.path);
        close(node);
        if (!node.directory) { files++; bytes += current.bytes; }
      }
      tree.removed = true;
      try { await lstat(target.path); throw new DeletionError('DELETE_INCOMPLETE', 'Native removal left the storage directory present.'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      return { files, bytes };
    },
    release,
  };
}
