import { createHash } from 'node:crypto';
import { lstat, realpath, readdir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/** The deletion engine has no DSH-global paths or authorization bypasses. */
export class DeletionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DeletionError';
    this.code = code;
    this.details = details;
  }
}

export function assertSessionId(id) {
  if (typeof id !== 'string' || !id.length || id.length > 512 || id.includes('\0')) {
    throw new DeletionError('INVALID_SESSION_ID', 'Invalid session identity.');
  }
  return id;
}

export function lifecycle(header) {
  return JSON.stringify([header.id, header.version, header.createdAt, header.cwd ?? null,
    header.origin ?? null, header.parentSession ?? null, header.isSeeded ?? false, header.delegationDepth ?? 0]);
}

/** Only owned subagents cascade. Independent forks are deliberately retained. */
export function deletionFamily(records, id) {
  const byId = new Map(records.map(record => [record.header.id, record]));
  if (!byId.has(id)) throw new DeletionError('NOT_FOUND', 'Session not found.', { sessionId: id });
  const selected = new Set([id]);
  let changed;
  do {
    changed = false;
    for (const { header } of records) {
      if (header.origin === 'subagent' && selected.has(header.parentSession) && !selected.has(header.id)) {
        selected.add(header.id);
        changed = true;
      }
    }
  } while (changed);
  return [...selected].map(key => byId.get(key));
}

/** Read references, never arbitrary path strings in tool text or deliverables. */
export function attachmentDigests(value) {
  const digests = new Set();
  const seen = new Set();
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object' || seen.has(item)) continue;
    seen.add(item);
    if (typeof item.attachmentId === 'string' && /^sha256:[a-f0-9]{64}$/.test(item.attachmentId)) {
      digests.add(item.attachmentId.slice(7));
    }
    for (const child of Object.values(item)) if (child && typeof child === 'object') pending.push(child);
  }
  return digests;
}

export function spillDirectoryName(id) {
  return `session-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
}

function inside(root, path) {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function statOrMissing(path) {
  try { return await lstat(path); } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Canonical, bounded, no-follow deletion target. The root itself is never removed. */
export async function inspectOwnedPath(root, path, { depth, maximumEntries = 100000 } = {}) {
  if (!isAbsolute(root) || !isAbsolute(path)) throw new DeletionError('UNSAFE_PATH', 'Absolute storage paths required.');
  const canonicalRoot = await realpath(root);
  const target = resolve(path);
  if (!inside(canonicalRoot, target)) throw new DeletionError('UNSAFE_PATH', 'Deletion target leaves its owned storage root.');
  const parts = relative(canonicalRoot, target).split(sep);
  if (depth !== undefined && parts.length !== depth) throw new DeletionError('UNSAFE_PATH', 'Unexpected storage directory depth.');
  let current = canonicalRoot;
  for (const part of parts) {
    current = join(current, part);
    const stats = await statOrMissing(current);
    if (!stats) return null;
    if (stats.isSymbolicLink()) throw new DeletionError('UNSAFE_SYMLINK', 'Refusing a symbolic link or junction in a deletion path.');
    if (current !== target && !stats.isDirectory()) throw new DeletionError('UNSAFE_PATH', 'A storage ancestor is not a directory.');
  }
  if (await realpath(target) !== target) throw new DeletionError('UNSAFE_SYMLINK', 'Storage target changed its canonical identity.');
  const identity = await lstat(target);
  let files = 0;
  let bytes = 0;
  let entries = 0;
  const pending = [target];
  while (pending.length) {
    const next = pending.pop();
    if (++entries > maximumEntries) throw new DeletionError('SCAN_LIMIT', 'Owned directory is too large to validate safely.');
    const stats = await lstat(next);
    if (stats.isSymbolicLink()) throw new DeletionError('UNSAFE_SYMLINK', 'Refusing a link inside session-owned storage.');
    if (stats.isDirectory()) {
      for (const child of await readdir(next)) pending.push(join(next, child));
    } else if (stats.isFile()) {
      files++;
      bytes += stats.size;
    } else {
      throw new DeletionError('UNSAFE_FILE_TYPE', 'Refusing a special file in session-owned storage.');
    }
  }
  return { root: canonicalRoot, path: target, files, bytes, dev: identity.dev, ino: identity.ino, depth };
}

export class SessionDeletionEngine {
  constructor(adapter) {
    this.adapter = adapter;
    this.busy = false;
    this.stopping = false;
    this.inflight = null;
  }

  async preview(sessionId, signal) {
    if (this.stopping) throw new DeletionError('UNLOADING', 'Plugin is unloading.');
    assertSessionId(sessionId);
    signal?.throwIfAborted();
    await this.adapter.preflight();
    const records = await this.adapter.records(signal);
    const family = deletionFamily(records, sessionId);
    const ids = family.map(record => record.header.id);
    await this.adapter.checkInactive(ids, signal);
    await this.adapter.checkFamily(family, records);
    const main = family[0];
    if (main.header.origin === 'subagent') throw new DeletionError('CHILD_SESSION', 'Delete an owned subagent through its parent session.');
    const paths = [];
    const directories = new Map();
    for (const record of family) {
      const path = await this.adapter.sessionPath(record.header.id);
      if (path) {
        const checked = await inspectOwnedPath(this.adapter.sessionRoot, path, { depth: 2 });
        if (checked) {
          if (paths.some(target => target.path === checked.path)) throw new DeletionError('DUPLICATE_DIRECTORY', 'Two sessions point to the same storage directory.');
          checked.nativeIdentity = await this.adapter.fileIdentity(checked.path);
          paths.push(checked);
          directories.set(record.header.id, checked);
        }
      }
      this.adapter.checkClosable(record.header.id);
    }
    const selected = new Set(family.map(record => record.header.id));
    const plan = {
      sessionId,
      identities: family.map(record => ({ id: record.header.id, lifecycle: lifecycle(record.header), parentSession: record.header.parentSession, directory: directories.get(record.header.id) ?? null })),
      summary: {
        sessionId,
        title: await this.adapter.title(main.header),
        sessionCount: family.length,
        childCount: family.length - 1,
        independentForkCount: records.filter(record => record.header.origin !== 'subagent' && selected.has(record.header.parentSession) && !selected.has(record.header.id)).length,
        liveCount: family.filter(record => this.adapter.isLive(record.header.id)).length,
        fileCount: paths.filter(Boolean).reduce((total, target) => total + target.files, 0),
        bytes: paths.filter(Boolean).reduce((total, target) => total + target.bytes, 0),
        paths: paths.filter(Boolean).slice(0, 8).map(target => target.path),
        workspacePreserved: true,
      },
    };
    await this.adapter.checkInactive(ids, signal);
    signal?.throwIfAborted();
    if (this.stopping) throw new DeletionError('UNLOADING', 'Plugin is unloading.');
    return plan;
  }

  /** Authorization is a caller-owned human decision, never a request boolean. */
  async delete(plan, authorize, { signal, callerSessionId } = {}) {
    if (this.stopping) throw new DeletionError('UNLOADING', 'Plugin is unloading.');
    if (typeof authorize !== 'function' || await authorize() !== true) {
      throw new DeletionError('CONFIRMATION_REQUIRED', 'Explicit human confirmation required.');
    }
    if (this.stopping) throw new DeletionError('UNLOADING', 'Plugin is unloading.');
    if (this.busy) throw new DeletionError('BUSY', 'Another deletion is already running.');
    signal?.throwIfAborted();
    if (callerSessionId && plan.identities.some(item => item.id === callerSessionId)) {
      throw new DeletionError('CALLER_SESSION', 'An agent cannot delete its own session or its owning parent; use the sidebar instead.');
    }
    this.busy = true;
    const operation = this.runDeletion(plan, signal);
    this.inflight = operation;
    try { return await operation; } finally {
      this.busy = false;
      this.inflight = null;
    }
  }

  async runDeletion(plan, signal) {
    const adapter = this.adapter;
    const ids = plan.identities.map(item => item.id);
    const selected = new Set(ids);
    const identity = new Map(plan.identities.map(item => [item.id, item]));
    const leases = [];
    const deletedIds = [];
    const errors = [];
    const warnings = [];
    const protectedAncestors = new Set();
    let files = 0, bytes = 0;
    let blocking, savedState, locks;
    let stopped = false;
    let keptSharedAttachments = 0, keptUnverifiedAttachments = 0;
    const protectParents = id => {
      const seen = new Set();
      for (let parent = identity.get(id)?.parentSession; selected.has(parent) && !seen.has(parent); parent = identity.get(parent)?.parentSession) {
        seen.add(parent); protectedAncestors.add(parent);
      }
    };
    try {
      await adapter.preflight();
      const before = await adapter.records(signal);
      this.verifyPlan(plan, before);
      await adapter.checkInactive(ids, signal);
      await adapter.checkFamily(deletionFamily(before, plan.sessionId), before);
      for (const id of ids) adapter.checkClosable(id);
      for (const item of await adapter.supplementalPaths(ids)) await inspectOwnedPath(item.root, item.path, { depth: item.depth });
      signal?.throwIfAborted();
      blocking = adapter.block(ids);
      // Close admission synchronously, then recheck work admitted after preview.
      // A failed check must not stop, archive, or otherwise mutate the family.
      await adapter.checkInactive(ids, signal);
      const admitted = await adapter.records(signal);
      this.verifyPlan(plan, admitted);
      for (const { id } of plan.identities) adapter.checkClosable(id);
      await adapter.checkInactive(ids, signal);
      savedState = adapter.captureState(ids);
      stopped = true;
      await adapter.stopAndClose(ids);
      const after = await adapter.records(signal);
      this.verifyPlan(plan, after);
      const logTargets = [];
      for (const id of ids) {
        if (adapter.isLive(id)) throw new DeletionError('STILL_LIVE', 'Session teardown did not detach its writer.');
        const path = await adapter.sessionPath(id);
        const target = path ? await inspectOwnedPath(adapter.sessionRoot, path, { depth: 2 }) : null;
        const confirmed = identity.get(id).directory;
        if (confirmed && (!target || target.path !== confirmed.path || target.dev !== confirmed.dev || target.ino !== confirmed.ino)) {
          throw new DeletionError('PATH_CHANGED', 'The confirmed session directory changed. Confirm again.');
        }
        if (target) {
          target.nativeIdentity = confirmed?.nativeIdentity ?? await adapter.fileIdentity(target.path);
          if (logTargets.some(item => item.target?.path === target.path)) throw new DeletionError('DUPLICATE_DIRECTORY', 'Two sessions share one storage directory.');
        }
        logTargets.push({ id, target });
      }
      const removedRefs = new Set();
      for (const id of ids) {
        for (const digest of attachmentDigests(await adapter.read(id, signal))) removedRefs.add(digest);
        for (const digest of adapter.pendingAttachmentDigests(id)) removedRefs.add(digest);
      }
      const survivingRefs = new Set(adapter.protectedAttachmentDigests(selected));
      const canCollectAttachments = adapter.attachmentCollectionSafe();
      let corpusComplete = canCollectAttachments;
      // The audited DSH store is shared across profiles and cannot prove exclusive
      // ownership. Do not read every unrelated transcript just to retain the same
      // objects anyway; report them as unverified instead of claiming exclusivity.
      if (canCollectAttachments) for (const record of after) {
        if (selected.has(record.header.id)) continue;
        try { for (const digest of attachmentDigests(await adapter.read(record.header.id, signal))) survivingRefs.add(digest); }
        catch (error) { if (signal?.aborted) throw error; corpusComplete = false; }
      }
      const orphans = new Set();
      for (const digest of removedRefs) {
        if (survivingRefs.has(digest)) keptSharedAttachments++;
        else if (corpusComplete && canCollectAttachments) orphans.add(digest);
        else keptUnverifiedAttachments++;
      }
      const extraTargets = [];
      for (const item of await adapter.supplementalPaths(ids)) {
        const target = await inspectOwnedPath(item.root, item.path, { depth: item.depth });
        if (target) extraTargets.push({ ...target, ownerSessionId: item.sessionId });
      }
      await adapter.prepareIndexErase();
      locks = await adapter.lockTargets([...logTargets.map(item => item.target), ...extraTargets].filter(Boolean));
      for (const { id, target } of logTargets) if (target) leases.push(await adapter.acquireLease(id, target.path));
      await adapter.checkInactive(ids, signal);
      signal?.throwIfAborted();
      // Reverse topological family order: a failed child keeps every ancestor
      // and its main row reachable for retry. No fs.rm is used in production.
      for (const { id, target } of [...logTargets].reverse()) {
        if (protectedAncestors.has(id)) {
          errors.push({ stage: 'session-log', sessionId: id, message: 'An owned child could not be removed; this parent was preserved for retry.' });
          continue;
        }
        try {
          const result = target ? await locks.remove(target) : { files: 0, bytes: 0 };
          files += result.files; bytes += result.bytes;
          deletedIds.push(id); adapter.markDeleted(id);
        } catch (error) {
          protectParents(id);
          errors.push({ stage: 'session-log', sessionId: id, message: String(error.message ?? error) });
        }
      }
      for (const target of extraTargets) {
        if (!deletedIds.includes(target.ownerSessionId)) continue;
        try { const result = await locks.remove(target); files += result.files; bytes += result.bytes; }
        catch (error) { errors.push({ stage: 'session-files', sessionId: target.ownerSessionId, path: target.path, message: String(error.message ?? error) }); }
      }
      await locks.release();
      locks = null;
      if (deletedIds.length === ids.length) {
        try { const result = await adapter.removeAttachments(orphans); files += result.files; bytes += result.bytes; keptSharedAttachments += result.kept; }
        catch (error) { errors.push({ stage: 'attachments', message: String(error.message ?? error) }); }
      }
      for (const id of deletedIds) {
        try { await adapter.purgeSessionData(id); }
        catch (error) { errors.push({ stage: 'session-cache', sessionId: id, message: String(error.message ?? error) }); }
      }
      if (deletedIds.length) {
        try { await adapter.finishIndexErase(deletedIds); }
        catch (error) { errors.push({ stage: 'search-index', message: String(error.message ?? error) }); }
        try { await adapter.removeReferences(deletedIds); }
        catch (error) { errors.push({ stage: 'session-references', message: String(error.message ?? error) }); }
        for (const id of deletedIds) {
          try { await adapter.verifyDeleted(id); }
          catch (error) { errors.push({ stage: 'verification', sessionId: id, message: String(error.message ?? error) }); }
        }
        adapter.notifyDeleted(deletedIds);
      }
      if (keptUnverifiedAttachments) warnings.push('Attachment objects without proof of exclusive ownership were retained.');
      return { status: errors.length ? 'partial' : 'deleted', sessionId: plan.sessionId,
        deletedSessionIds: deletedIds, stoppedSessionIds: ids, deletedFiles: files, deletedBytes: bytes,
        workspacePreserved: true, keptSharedAttachments, keptUnverifiedAttachments, warnings, errors: errors.slice(0, 12) };
    } catch (error) {
      if (deletedIds.length) return { status: 'partial', sessionId: plan.sessionId, deletedSessionIds: deletedIds,
        stoppedSessionIds: stopped ? ids : [], workspacePreserved: true, errors: [{ stage: 'cleanup', message: String(error.message ?? error) }] };
      if (savedState) {
        try { await adapter.restoreState(savedState); }
        catch (restoreError) { throw new DeletionError('RESTORE_FAILED', `${error.message}; archive/pin restoration also failed: ${restoreError.message}`, { stoppedSessionIds: ids }); }
      }
      if (stopped) throw new DeletionError(error.code ?? 'FAILED', `${error.message} Related activities may already have stopped; no completed session-directory removal was recorded.`, { stoppedSessionIds: ids });
      throw error;
    } finally {
      try { await locks?.release(); } catch (error) { warnings.push('Native directory lock release failed; restart DSH.'); adapter.warn(String(error)); }
      for (const lease of leases.reverse()) try { await lease.release(); } catch (error) { adapter.warn(`Deletion lock release failed: ${String(error)}`); }
      blocking?.();
    }
  }

  verifyPlan(plan, records) {
    const family = deletionFamily(records, plan.sessionId);
    const actual = new Map(family.map(record => [record.header.id, lifecycle(record.header)]));
    if (actual.size !== plan.identities.length || plan.identities.some(item => actual.get(item.id) !== item.lifecycle)) {
      throw new DeletionError('PLAN_CHANGED', 'Session identity or owned children changed. Preview and confirm again.');
    }
  }

  async dispose() { this.stopping = true; await this.inflight; }
}
