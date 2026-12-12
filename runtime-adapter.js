import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DeletionError, attachmentDigests, inspectOwnedPath, spillDirectoryName } from './core.js';
import { lockOwnedTrees, nativePathIdentity, win32Bindings } from './win32-delete.js';

const ORIGINAL = Symbol.for('cordis.original');
const EFFECT = Symbol.for('cordis.effect');
export const original = value => value?.[ORIGINAL] ?? value;

function requireMethods(value, methods, label) {
  if (!value || methods.some(name => typeof value[name] !== 'function')) {
    throw new DeletionError('UNSUPPORTED_RUNTIME', `Unsupported ${label} implementation. No session data was removed.`);
  }
}

/** Restore only our exact wrapper, never overwrite a later plugin's change. */
export function wrapMethod(object, name, intercept) {
  const prior = Object.getOwnPropertyDescriptor(object, name);
  const method = object[name];
  if (typeof method !== 'function' || prior?.configurable === false) throw new DeletionError('UNSUPPORTED_RUNTIME', `Cannot safely guard ${name}.`);
  function wrapper(...args) { return intercept.call(this, method, args); }
  Object.defineProperty(object, name, { configurable: true, enumerable: prior?.enumerable ?? false, writable: true, value: wrapper });
  return () => {
    if (object[name] !== wrapper) return;
    if (prior) Object.defineProperty(object, name, prior);
    else Reflect.deleteProperty(object, name);
  };
}

/** Exact-version fallback for Agents whose published handles were discarded. */
export function findLifecycleDisposer(root, loop, sessionId) {
  const scopeLabel = `agentLoop.scope(${sessionId})`;
  const ownerLabel = `agentLoop.lifecycle(${sessionId})`;
  const scope = [...loop.runtime.ctx.fiber._disposables].filter(dispose => dispose[EFFECT]?.label === scopeLabel);
  const fibers = new Set([root.fiber]);
  for (const runtime of root.registry.values()) for (const fiber of runtime.fibers) fibers.add(fiber);
  const owners = [];
  for (const fiber of fibers) {
    if (!fiber._disposables?.[Symbol.iterator]) throw new DeletionError('UNSUPPORTED_RUNTIME', 'Unknown Cordis effect ledger.');
    for (const dispose of fiber._disposables) if (dispose[EFFECT]?.label === ownerLabel) owners.push(dispose);
  }
  if (scope.length !== 1 || owners.length !== 1) {
    throw new DeletionError('UNSUPPORTED_LIFECYCLE', 'Cannot identify this live session’s complete lifecycle. Restart DSH, then try again.');
  }
  // The OWNER wrapper executes ordered teardown and then removes the loop
  // wrapper too. Disposing agent.ctx.fiber or the loop wrapper alone is wrong.
  return owners[0];
}

/** Work through the one owning connection and its serialized queue. */
export async function prepareOwnedSearchErase(query) {
  await query._serialized(undefined, async () => {
    await query._ensureReady(undefined);
    const db = query._requireDb();
    const { application_id } = db.prepare('PRAGMA application_id').get();
    const { user_version } = db.prepare('PRAGMA user_version').get();
    if (application_id !== 1146308689 || user_version !== 8) throw new DeletionError('UNSUPPORTED_INDEX', 'Unsupported derived search index.');
    db.exec('PRAGMA secure_delete = ON');
    db.prepare("INSERT INTO persisted_docs(persisted_docs, rank) VALUES('secure-delete', 1)").run();
  });
}

export async function finishOwnedSearchErase(query, ids) {
  await query._serialized(undefined, async () => {
    await query._ensureReady(undefined);
    const db = query._requireDb();
    let began = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      began = true;
      for (const id of ids) {
        query._deleteSession('persisted', id);
        query._deleteSession('live', id);
      }
      const generation = query._mainGeneration() + 1;
      db.prepare('UPDATE search_state SET global_generation = ? WHERE singleton = 1').run(generation);
      db.exec('COMMIT');
      began = false;
      query._globalGeneration += 1;
      query._localGeneration = Math.max(query._localGeneration, generation);
    } catch (error) {
      if (began) db.exec('ROLLBACK');
      throw error;
    }
    // Rebuild removes obsolete FTS segments from older revisions as well as
    // current rows; VACUUM then removes free pages, and truncate clears old WAL.
    db.prepare("INSERT INTO persisted_docs(persisted_docs) VALUES('rebuild')").run();
    db.exec('VACUUM');
    const { journal_mode } = db.prepare('PRAGMA journal_mode').get();
    if (journal_mode === 'wal') {
      const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (checkpoint.busy !== 0 || checkpoint.log > 0) throw new DeletionError('INDEX_BUSY', 'Search-index WAL could not be fully truncated.');
    }
    for (const id of ids) {
      const persisted = db.prepare('SELECT count(*) AS n FROM persisted_sessions WHERE id = ?').get(id).n;
      const documents = db.prepare('SELECT count(*) AS n FROM persisted_docs WHERE session_id = ?').get(id).n;
      const live = db.prepare('SELECT count(*) AS n FROM live_sessions WHERE id = ?').get(id).n;
      if (persisted || documents || live) throw new DeletionError('INDEX_NOT_REMOVED', 'Search-index verification failed.');
    }
  });
}

export function fenceOwnedRecordWrites(unit, table, sessionIdOf, blocked, deleted, validateOwner) {
  return wrapMethod(unit, 'putRecord', async function (method, args) {
    if (args[0] === table) {
      const sessionId = sessionIdOf(args[1], args[2]);
      const reject = () => {
        if (blocked.has(sessionId) || deleted.has(sessionId)) throw new DeletionError('SESSION_DELETING', 'A deleted session cannot regain durable data.');
      };
      reject();
      if (validateOwner && !await validateOwner(sessionId)) throw new DeletionError('MISSING_SESSION', 'Reminder data must belong to an existing session.');
      reject();
    }
    return method.apply(this, args);
  });
}

/** DSH 0.2.2 task ownership follows the target, never notification involvement. */
export function scheduleSessionId(task) {
  const target = task?.target;
  if (target?.kind === 'new') return undefined;
  if ((target?.kind === 'session' || target?.kind === 'new_once') && typeof target.sessionId === 'string' && target.sessionId.length) {
    return target.sessionId;
  }
  throw new DeletionError('UNSUPPORTED_SCHEDULE', 'Unsupported reminder target. No reminder data was removed.');
}

/** Fence the durable boundary, before KvTable can reinsert a queued write in memory. */
export function fenceScheduleRecordWrites(unit, blocked, deleted, exists) {
  return wrapMethod(unit, 'putRecord', async function (method, args) {
    if (args[0] === 'tasks') {
      const task = args[2];
      const targetId = scheduleSessionId(task);
      const reject = () => {
        for (const id of [targetId, task.pendingDelivery?.targetSessionId]) {
          if (id !== undefined && (blocked.has(id) || deleted.has(id))) {
            throw new DeletionError('SESSION_DELETING', 'A deleted session cannot receive or regain reminder data.');
          }
        }
      };
      reject();
      // new_once reserves a future identity and new creates a fresh Session per
      // delivery. Neither requires an existing Session at task creation time.
      if (task.target.kind === 'session' && !await exists(targetId)) {
        throw new DeletionError('MISSING_SESSION', 'A reminder targeting an existing session must have a live or stored session.');
      }
      reject(); // the existence query may have yielded to deletion admission
    }
    return method.apply(this, args);
  });
}

export async function purgeOwnedScheduleRows(schedule, sessionId) {
  return schedule.serialize(async () => {
    const tasks = (await schedule.getDomain()).table('tasks');
    const keys = [...tasks.entries()].filter(([, task]) => scheduleSessionId(task) === sessionId).map(([key]) => key);
    // Use the v2 owner's atomic deleteMany boundary. It also notifies clients
    // after an unknown-state backend error instead of hiding a partial write.
    const removed = await schedule.removeRows(keys, 'Session reminder removal failed', true);
    if ([...tasks.entries()].some(([, task]) => scheduleSessionId(task) === sessionId)) {
      throw new DeletionError('SCHEDULE_REMAINS', 'Session-targeted reminder instructions or delivery history remain.');
    }
    return removed;
  });
}

export class RuntimeAdapter {
  constructor(ctx) {
    this.ctx = ctx;
    this.root = ctx.root;
    this.persistence = original(ctx.sessionPersistence);
    this.query = original(ctx.sessionQuery);
    this.agents = original(ctx.agents);
    this.sessions = original(ctx.sessions);
    this.loop = original(ctx.agentLoop);
    this.workspaces = original(ctx.workspaceRegistry);
    this.cache = original(ctx.sessionProjectionCache);
    this.domains = original(ctx.storageDomain);
    this.spills = original(ctx.spillStore);
    this.schedule = original(ctx.schedule);
    this.fencedUnits = new WeakSet();
    this.uploads = original(ctx.get('fileUploads'));
    this.subagents = original(ctx.get('subagents'));
    this.blocked = new Set();
    this.deleted = new Set();
    this.handles = new Map();
    this.uploading = new Map();
    this.pending = new Map();
    this.closedEmpty = new Map();
    this.starting = new Map();
    this.restorers = [];
    this.lastRecords = [];
    this.sessionRoot = resolve(this.persistence.root);
  }

  async preflight() {
    // Windows uses the runtime's named semaphore; removing a POSIX lock inode
    // would lose exclusion, so this audited adapter deliberately refuses POSIX.
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new DeletionError('UNSUPPORTED_PLATFORM', 'This adapter requires Windows x64.');
    if (this.persistence.constructor.name !== 'JsonlSessionPersistence' || this.query.constructor.name !== 'SqliteSessionQueryEngine') {
      throw new DeletionError('UNSUPPORTED_BACKEND', 'This release requires the JSONL persistence and SQLite query backends.');
    }
    requireMethods(this.persistence, ['list', 'stat', 'open', 'create', 'findLog', 'acquireLease', 'memoizeStoredLog'], 'session persistence');
    requireMethods(this.persistence.tracker, ['hasPending', 'pendingOf'], 'writer tracker');
    if (!(this.persistence.tracker.writers instanceof Map) || !(this.persistence.tracker.openHandles instanceof Set)) {
      throw new DeletionError('UNSUPPORTED_RUNTIME', 'Unknown writer ownership ledger.');
    }
    requireMethods(this.root, ['waterfall'], 'session activity query');
    requireMethods(this.agents, ['get', 'list', 'enter'], 'agent registry');
    requireMethods(this.sessions, ['get', 'list', 'enter', 'liveEntryFor', 'detachEntered'], 'session lifecycle');
    requireMethods(this.query, ['_serialized', '_ensureReady', '_requireDb', '_deleteSession', '_mainGeneration'], 'query queue');
    requireMethods(this.query._observations, ['store', 'read'], 'prepared-history cache');
    if (!(this.query._observations.cache instanceof Map)) throw new DeletionError('UNSUPPORTED_CACHE', 'Unknown prepared-history cache.');
    requireMethods(this.cache, ['put', 'requireTable'], 'projection cache');
    requireMethods(this.spills, ['gatherRoots', 'saveText'], 'local spill storage');
    requireMethods(this.workspaces, ['list', 'archiveSession', 'unarchiveSession', 'unpinSession', 'pinSession'], 'workspace registry');
    if (!(this.persistence.coldLogMemo instanceof Map) || !(this.persistence.migrationPreparations instanceof Map) ||
        !this.loop.runtime?.ctx?.fiber?._disposables?.[Symbol.iterator] || typeof this.root.registry.values !== 'function' ||
        !(this.workspaces.headers instanceof Map) || !(this.workspaces.sessionPaths instanceof Map) ||
        !Number.isSafeInteger(this.query._globalGeneration) || !Number.isSafeInteger(this.query._localGeneration)) {
      throw new DeletionError('UNSUPPORTED_RUNTIME', 'A version-gated runtime adapter does not match this DSH installation.');
    }
    this.sessionRoot = await realpath(this.persistence.root);
    if (!isAbsolute(this.sessionRoot) || resolve(this.persistence.root).toLowerCase() !== this.sessionRoot.toLowerCase()) {
      throw new DeletionError('UNSAFE_STORAGE_ALIAS', 'The session storage root must be a canonical physical path, not a junction or other path alias.');
    }
    await win32Bindings();
    await this.query._serialized(undefined, async () => {
      await this.query._ensureReady(undefined);
      const db = this.query._requireDb();
      if (db.prepare('PRAGMA application_id').get().application_id !== 1146308689 || db.prepare('PRAGMA user_version').get().user_version !== 8) {
        throw new DeletionError('UNSUPPORTED_INDEX', 'Unsupported derived search-index schema.');
      }
      const version = db.prepare('SELECT sqlite_version() AS version').get().version.split('.').map(Number);
      if (version[0] < 3 || version[0] === 3 && version[1] < 42) throw new DeletionError('UNSUPPORTED_INDEX', 'SQLite FTS secure-delete support is required.');
    });
    requireMethods(this.schedule, ['serialize', 'getDomain', 'emitChanged', 'catalog', 'removeRows'], 'v2 reminder owner');
    this.scheduleDomain = original(await this.schedule.getDomain());
    if (original(this.domains.get('schedule')) !== this.scheduleDomain) throw new DeletionError('UNSUPPORTED_SCHEDULE', 'Reminder domain ownership differs.');
    requireMethods(this.scheduleDomain.unit, ['putRecord', 'deleteRecord', 'deleteRecords'], 'reminder durable boundary');
    requireMethods(this.scheduleDomain.table('tasks'), ['entries', 'deleteMany', 'get'], 'v2 reminder task table');
    for (const [, task] of this.scheduleDomain.table('tasks').entries()) scheduleSessionId(task);
    if (this.schedule.runtime) requireMethods(this.schedule.runtime, ['isExecutionActive', 'requestDrive'], 'reminder execution owner');
    this.cacheDomain = original(this.domains.get('session_projcache'));
    requireMethods(this.cacheDomain.unit, ['putRecord'], 'projection durable boundary');
    this.table = original(this.cache.requireTable());
    if (original(this.cacheDomain.table('sessions')) !== this.table) throw new DeletionError('UNSUPPORTED_CACHE', 'Projection cache table identity does not match.');
    requireMethods(this.table, ['delete', 'get'], 'cache KV table');
  }

  fenceDomain(domain, name) {
    domain = original(domain);
    const unit = original(domain.unit);
    if (this.fencedUnits.has(unit)) return;
    requireMethods(unit, ['putRecord'], `${name} durable boundary`);
    const restore = name === 'schedule'
      ? fenceScheduleRecordWrites(unit, this.blocked, this.deleted, async id => this.isLive(id) || Boolean(await this.persistence.stat(id)))
      : fenceOwnedRecordWrites(unit, 'sessions', key => key, this.blocked, this.deleted);
    this.restorers.push(restore);
    this.fencedUnits.add(unit);
  }

  installGuards() {
    const adapter = this;
    this.fenceDomain(this.scheduleDomain, 'schedule');
    this.fenceDomain(this.cacheDomain, 'session_projcache');
    this.restorers.push(wrapMethod(this.domains, 'open', async function (method, args) {
      const domain = await method.apply(this, args);
      if (args[0].name === 'schedule' || args[0].name === 'session_projcache') adapter.fenceDomain(domain, args[0].name);
      return domain;
    }));
    const deny = id => { if (adapter.blocked.has(id) || adapter.deleted.has(id)) throw new DeletionError('SESSION_DELETING', 'This session is being permanently deleted.'); };
    this.restorers.push(wrapMethod(this.persistence, 'open', function (method, args) {
      if (args[1] === 'write' || adapter.deleted.has(args[0])) deny(args[0]);
      return method.apply(this, args);
    }));
    this.restorers.push(wrapMethod(this.persistence, 'create', function (method, args) {
      deny(args[0].id);
      if (args[0].origin === 'subagent') deny(args[0].parentSession);
      return method.apply(this, args);
    }));
    this.restorers.push(wrapMethod(this.persistence, 'memoizeStoredLog', function (method, args) {
      if (adapter.blocked.has(args[0]) || adapter.deleted.has(args[0])) return;
      return method.apply(this, args);
    }));
    this.restorers.push(wrapMethod(this.query._observations, 'store', function (method, args) {
      if (adapter.blocked.has(args[0]) || adapter.deleted.has(args[0])) return;
      return method.apply(this, args);
    }));
    this.restorers.push(wrapMethod(this.query._observations, 'read', function (method, args) {
      deny(args[0]);
      return method.apply(this, args);
    }));
    this.restorers.push(wrapMethod(this.cache, 'put', function (method, args) {
      if (adapter.blocked.has(args[0]) || adapter.deleted.has(args[0])) return Promise.resolve();
      return method.apply(this, args);
    }));
    for (const name of ['createAgent', 'resume']) {
      this.restorers.push(wrapMethod(this.loop, name, async function (method, args) {
        const options = args[1];
        const id = name === 'resume' ? options.resumeSessionId : options.sessionId;
        const parentId = options.parentAgent?.session.id ?? (options.meta?.origin === 'subagent' ? options.meta.parentSession : undefined);
        deny(id);
        deny(parentId);
        return adapter.trackStart([id, parentId], async () => {
          const handle = await method.apply(this, args); // preserve caller/owner contexts
          if (adapter.blocked.has(handle.agent.session.id) || adapter.deleted.has(handle.agent.session.id)) {
            await handle.dispose();
            throw new DeletionError('SESSION_DELETING', 'Session creation raced with deletion.');
          }
          adapter.handles.set(handle.agent.session.id, handle.dispose);
          return handle;
        });
      }));
    }
    this.restorers.push(wrapMethod(this.sessions, 'enter', function (method, args) {
      deny(args[0].id);
      if (args[0].header.origin === 'subagent') deny(args[0].header.parentSession);
      return method.apply(this, args);
    }));
    this.restorers.push(wrapMethod(this.agents, 'enter', function (method, args) {
      deny(args[0].id);
      if (args[0].session.header.origin === 'subagent') deny(args[0].session.header.parentSession);
      return method.apply(this, args);
    }));
    if (this.subagents) {
      this.restorers.push(wrapMethod(this.subagents, 'startActivation', function (method, args) {
        const spec = args[0];
        deny(spec.request.parent.id);
        deny(spec.childId);
        return adapter.trackStart([spec.request.parent.id, spec.childId], () => method.apply(this, args));
      }));
    }
    this.restorers.push(wrapMethod(this.spills, 'saveText', function (method, args) {
      deny(args[0].owner.sessionId);
      return method.apply(this, args);
    }));
    if (this.uploads?.stagedFiles instanceof WeakMap && typeof this.uploads.commit === 'function') {
      this.restorers.push(wrapMethod(this.uploads, 'commit', async function (method, args) {
        const id = args[0].session.id;
        deny(id);
        adapter.uploading.set(id, (adapter.uploading.get(id) ?? 0) + 1);
        try { return await method.apply(this, args); } finally {
          const count = adapter.uploading.get(id) - 1;
          if (count) adapter.uploading.set(id, count);
          else adapter.uploading.delete(id);
        }
      }));
    }
    this.restorers.push(this.ctx.on('api-session/added', summary => {
      if (this.deleted.has(summary.id)) this.root.emit('api-session/removed', summary.id);
    }, { global: true }));
    this.restorers.push(this.ctx.on('agent/disposed', event => {
      const agent = event.agent ?? event;
      if (agent?.session?.id) this.handles.delete(agent.session.id);
    }, { global: true }));
  }

  async records(signal) {
    const records = await this.persistence.list(signal ? { signal } : undefined);
    const byId = new Map(records.map(record => [record.header.id, record]));
    for (const session of this.sessions.list()) if (!byId.has(session.id)) byId.set(session.id, { header: session.header });
    for (const [id, header] of this.closedEmpty) if (!byId.has(id)) byId.set(id, { header, transient: true });
    this.lastRecords = [...byId.values()];
    return this.lastRecords;
  }

  async checkFamily(family, records) {
    const selected = new Set(family.map(record => record.header.id));
    for (const record of records) {
      if (!selected.has(record.header.id) && !selected.has(record.header.parentSession)) continue;
      const log = await this.persistence.findLog(record.header.id);
      if (log && log.sourceVersion !== 4) {
        throw new DeletionError('UPGRADE_REQUIRED', 'Open this session and its related forks in DSH to finish their format upgrade before deleting.');
      }
    }
    this.protectedPaths = [];
    const paths = new Set([...records.map(record => record.header.cwd), ...this.workspaces.list().map(workspace => workspace.path)].filter(Boolean));
    for (const path of paths) {
      try { this.protectedPaths.push(await realpath(path)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  protectWorkspace(path) {
    for (const workspace of this.protectedPaths ?? []) {
      const rel = relative(path, workspace);
      if (rel === '' || rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel)) {
        throw new DeletionError('WORKSPACE_PROTECTED', 'An owned-storage target contains a project workspace and cannot be removed.');
      }
    }
  }

  async sessionPath(id) {
    const selected = await this.persistence.findLog(id);
    if (!selected) return null;
    if (dirname(selected.currentPath) !== dirname(selected.sourcePath)) throw new DeletionError('UNSAFE_PATH', 'Session generations disagree about their directory.');
    const rawPath = dirname(selected.sourcePath);
    const rel = relative(resolve(this.persistence.root), rawPath);
    if (rel.split(/[\\/]/).length !== 2 || rel.startsWith('..') || isAbsolute(rel)) throw new DeletionError('UNSAFE_PATH', 'Unexpected session directory.');
    // Do NOT realpath(rawPath): that would erase evidence that A is a junction
    // to B. Only the explicit storage root may be canonicalized; every child
    // must pass the no-follow scanner before being used as a deletion target.
    const path = resolve(this.sessionRoot, rel);
    this.protectWorkspace(path);
    const checked = await inspectOwnedPath(this.sessionRoot, path, { depth: 2 });
    if (!checked) return null;
    const leaf = await lstat(join(path, basename(selected.sourcePath)));
    if (leaf.isSymbolicLink() || !leaf.isFile()) throw new DeletionError('UNSAFE_SYMLINK', 'Unsafe session log artifact.');
    return checked.path;
  }

  async title(header) {
    const live = this.sessions.get(header.id);
    const projection = live ? this.root.get('sessionProjections')?.cachedSnapshot(live) : this.cache.cachedSnapshot(header);
    const title = projection?.values?.title;
    return typeof title === 'string' ? title.slice(0, 200) : header.id;
  }

  isLive(id) { return this.agents.get(id) !== undefined || this.sessions.get(id) !== undefined; }

  denyStart(id) {
    if (this.blocked.has(id) || this.deleted.has(id)) throw new DeletionError('SESSION_DELETING', 'This session is being permanently deleted.');
  }

  async trackStart(ids, operation) {
    const keys = [...new Set(ids.filter(id => typeof id === 'string'))];
    for (const id of keys) this.starting.set(id, (this.starting.get(id) ?? 0) + 1);
    try { return await operation(); } finally {
      for (const id of keys) {
        const remaining = this.starting.get(id) - 1;
        if (remaining) this.starting.set(id, remaining);
        else this.starting.delete(id);
      }
    }
  }

  assertInactive(ids) {
    const selected = new Set(ids);
    const running = (id, activity) => {
      throw new DeletionError('SESSION_RUNNING', 'Running sessions or their owned subagents cannot be deleted. Wait for the work to finish, then try again.', { sessionId: id, activity });
    };
    const jobs = original(this.ctx.get('jobs'));
    for (const id of ids) {
      if (this.starting.has(id) || this.persistence.tracker.writers.get(id) === null) {
        throw new DeletionError('SESSION_STARTING', 'Wait for this session to finish starting, then try again.', { sessionId: id });
      }
      const agent = this.agents.get(id);
      // status is the public Agent turn contract, including tools and waits.
      // ReactLoopAgent maintenance owns activityDone but deliberately reports idle.
      if (agent?.status === 'running' || agent?.phase?.kind === 'maintenance') running(id, agent.phase?.kind ?? 'turn');
      if (jobs) {
        requireMethods(jobs, ['list'], 'background job registry');
        if (jobs.list(id).some(job => job.owner === id && (job.status === 'running' || job.status === 'stopping'))) running(id, 'job');
      }
    }
    // v2 standalone tasks may reserve a not-yet-delivered Session even when
    // paused. Never delete that identity and let a later retry recreate it.
    if (this.scheduleDomain) for (const [, task] of this.scheduleDomain.table('tasks').entries()) {
      const targetId = scheduleSessionId(task);
      if (selected.has(targetId) && (task.status === 'active' || this.schedule.runtime?.isExecutionActive(task.record.id))) {
        running(targetId, 'schedule');
      }
      const pendingId = task.pendingDelivery?.targetSessionId;
      if (selected.has(pendingId)) throw new DeletionError('SCHEDULE_PENDING',
        'A reminder has a reserved delivery for this session. Delete or retarget that reminder before deleting the session.',
        { sessionId: pendingId, taskId: task.record.id });
    }
    const manager = this.subagents?.manager;
    if (manager) {
      if (!(manager.resident instanceof Map) || !(manager.materializations instanceof Set)) throw new DeletionError('UNSUPPORTED_RUNTIME', 'Unknown subagent activation ledger.');
      // A parked local activation is not running. External executions and
      // admitted child materializations still own work without a local Agent.
      for (const activation of manager.resident.values()) {
        if (activation.kind === 'external' && selected.has(activation.parent.id)) running(activation.parent.id, 'external-subagent');
      }
      for (const materialization of manager.materializations) {
        const seen = new Set();
        let parent = materialization.lineage[0];
        while (parent && !seen.has(parent.id)) {
          seen.add(parent.id);
          if (selected.has(parent.id)) running(parent.id, 'subagent-starting');
          const header = parent.session.header;
          // Manager runtime ancestry also crosses independent fork links; the
          // deletion family deliberately does not. Stop at that ownership edge.
          if (header.origin !== 'subagent') break;
          parent = materialization.lineage.find(agent => agent.id === header.parentSession);
        }
      }
    }
  }

  async checkInactive(ids, signal) {
    this.assertInactive(ids);
    for (const id of ids) {
      signal?.throwIfAborted();
      // Published Workspace admission composes turn/job/owned-descendant facts;
      // unlike subagent list activity, it never equates Session presence with work.
      const activity = await this.root.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]));
      if (!Array.isArray(activity)) throw new DeletionError('UNSUPPORTED_RUNTIME', 'Unknown session activity response.');
      if (activity.length) throw new DeletionError('SESSION_RUNNING', 'Running sessions or their owned subagents cannot be deleted. Wait for the work to finish, then try again.', { sessionId: id, activity });
    }
    // Public queries may await other providers; check synchronous ownership again.
    this.assertInactive(ids);
  }

  sessionEntry(id) {
    const session = this.sessions.get(id);
    const entry = this.sessions.liveEntryFor(session);
    if (entry.id !== id || entry.session !== session || entry.announcement !== 'complete' || entry.appending || entry.detachRequested) {
      throw new DeletionError('UNSUPPORTED_LIFECYCLE', 'Cannot safely detach this Session publication; its announcement must be complete and quiescent.');
    }
    return entry;
  }

  checkClosable(id) {
    if (this.uploading.has(id)) throw new DeletionError('UPLOAD_IN_PROGRESS', 'Wait for this session’s upload to finish or cancel it, then try again.');
    const writer = this.persistence.tracker.writers.get(id);
    if (writer === null) throw new DeletionError('SESSION_STARTING', 'Wait for this session to finish starting, then try again.');
    const pending = this.persistence.tracker.pendingOf(id);
    if (pending && (!writer || writer.id !== id || writer.header !== pending.header)) {
      throw new DeletionError('UNSUPPORTED_LIFECYCLE', 'Cannot identify this pending session’s exact write handle.');
    }
    if (writer) requireMethods(writer, ['close'], 'session write handle');
    if (!this.isLive(id)) return;
    if (!this.agents.get(id)) {
      this.sessionEntry(id); // SessionStore.enter owns publication, not a driver.
      return;
    }
    if (!this.handles.has(id)) findLifecycleDisposer(this.root, this.loop, id);
  }

  block(ids) {
    const guards = [];
    const selected = new Set(ids);
    const manager = this.subagents?.manager;
    const pausedSettlements = new Set();
    for (const id of ids) this.blocked.add(id);
    const restore = () => {
      for (const release of guards.splice(0).reverse()) release();
      for (const id of ids) {
        this.blocked.delete(id);
        this.pending.delete(id);
        this.closedEmpty.delete(id);
      }
      for (const activation of pausedSettlements) if (manager.resident.get(activation.childId) === activation) manager.wake(activation);
      pausedSettlements.clear();
    };
    try {
      // Scope these wrappers to this transaction, so a disposer never retains a
      // deleted Agent's complete history in the plugin's long-lived ledger.
      for (const id of ids) {
        const agent = this.agents.get(id);
        if (!agent) continue;
        requireMethods(agent, ['send', 'wakeDriver', 'runMaintenance'], 'ReactLoopAgent admission');
        for (const name of ['send', 'wakeDriver', 'runMaintenance']) {
          guards.push(wrapMethod(agent, name, (method, args) => {
            this.denyStart(id);
            return method.apply(agent, args);
          }));
        }
      }
      const jobs = original(this.ctx.get('jobs'));
      if (jobs) guards.push(wrapMethod(jobs, 'start', function (method, args) {
        for (const id of ids) if (args[0].owner === id) throw new DeletionError('SESSION_DELETING', 'This session is being permanently deleted.');
        return method.apply(this, args);
      }));
      if (manager) {
        requireMethods(manager, ['settlementState', 'wake'], 'subagent settlement');
        guards.push(wrapMethod(manager, 'assertAdmitting', function (method, args) {
          if (selected.has(args[0].id)) throw new DeletionError('SESSION_DELETING', 'This session is being permanently deleted.');
          return method.apply(this, args);
        }));
        guards.push(wrapMethod(manager, 'settlementState', function (method, args) {
          const activation = args[0];
          if (selected.has(activation.childId) && activation.closing === undefined) {
            // The native watcher retries a synchronous runMaintenance refusal.
            // Park on its existing poke instead; explicit drain or rollback wakes it.
            pausedSettlements.add(activation);
            return 'wait';
          }
          return method.apply(this, args);
        }));
      }
      return restore;
    } catch (error) {
      restore();
      throw error;
    }
  }

  captureState(ids) {
    return ids.map(id => ({ id, archived: this.workspaces.archivedSessionIds.includes(id), pinned: this.workspaces.pinnedSessionIds.includes(id) }));
  }

  async restoreState(saved) {
    for (const item of saved) {
      if (!item.archived) await this.workspaces.unarchiveSession(item.id);
      if (item.pinned && await this.persistence.stat(item.id)) await this.workspaces.pinSession(item.id);
    }
  }

  async stopAndClose(ids) {
    await this.checkInactive(ids);
    const liveParents = [];
    const emptyCandidates = new Map();
    for (const id of ids) {
      const agent = this.agents.get(id);
      const session = this.sessions.get(id) ?? agent?.session;
      const pending = this.persistence.tracker.pendingOf(id);
      if (session || pending) {
        const staged = this.uploads?.stagedFiles?.get(session);
        this.pending.set(id, attachmentDigests([session?.snapshotEvents(), staged ? [...staged.values()] : []]));
        if (!await this.sessionPath(id)) emptyCandidates.set(id, session?.header ?? pending.header);
      }
      if (agent) liveParents.push(agent);
    }
    // Recheck after asynchronous path inspection and before any lifecycle work.
    await this.checkInactive(ids);
    for (const id of ids) {
      const migration = this.persistence.migrationPreparations.get(id);
      if (migration && !migration.settled) {
        migration.controller.abort(new Error('Session deletion requested.'));
        await migration.promise.catch(() => {});
      }
      // Normal archive admission refuses activity; never stop a turn/job to
      // make a running Session deletable. Already-archived targets need no stop.
      await this.workspaces.archiveSession(id);
    }
    if (liveParents.length && this.subagents) {
      const selected = new Set(ids);
      const drains = [];
      for (const parent of liveParents) {
        if (this.agents.get(parent.id) !== parent) continue;
        const children = this.lastRecords.filter(({ header }) => selected.has(header.id) && header.origin === 'subagent' && header.parentSession === parent.id).map(({ header }) => header.id);
        if (children.length) drains.push({ parent, children });
      }
      // Demand a teardown seam only when owned in-tree work exists: a session
      // without owned children is deletable on any release that changed it.
      if (drains.length) {
        if (typeof this.subagents.drainChildren === 'function') {
          for (const { parent, children } of drains) await this.subagents.drainChildren(parent, children);
        } else if (typeof this.subagents.drainDescendants === 'function') {
          // 0.2.2-rc.5 replaced the per-parent child drain with a root-scoped tree
          // drain. It acts only on exact roots, so a member parent is left alone and
          // the later STILL_LIVE check fails closed instead of deleting.
          await this.subagents.drainDescendants(drains.map(({ parent }) => parent));
        } else {
          throw new DeletionError('UNSUPPORTED_RUNTIME', 'Unsupported selected subagent teardown implementation. No session data was removed.');
        }
      }
    }
    for (const id of [...ids].reverse()) {
      if (!this.isLive(id)) continue;
      if (this.agents.get(id)) {
        const dispose = this.handles.get(id) ?? findLifecycleDisposer(this.root, this.loop, id);
        await dispose();
        this.handles.delete(id);
      } else {
        this.sessions.detachEntered(this.sessionEntry(id));
      }
      if (this.isLive(id)) throw new DeletionError('STILL_LIVE', 'The ordered lifecycle teardown did not detach this session.');
    }
    // Stable pending writers and borrowed read handles need no live Agent.
    // Closing their exact backend handles also drops unmaterialized headers.
    const selected = new Set(ids);
    for (const handle of [...this.persistence.tracker.openHandles]) if (selected.has(handle.id)) await handle.close();
    for (const [id, header] of emptyCandidates) if (!await this.persistence.stat(id)) this.closedEmpty.set(id, header);
    // Never wait for runtime.running inside its own serialize slot.
    await this.schedule.runtime?.running;
    await this.schedule.serialize(async () => undefined);
  }

  acquireLease(id, path) { return this.persistence.acquireLease(id, undefined, path); }

  async read(id, signal) {
    const live = this.sessions.get(id);
    if (live) return live.snapshotEvents();
    if (this.closedEmpty.has(id)) return [];
    const handle = await this.persistence.open(id, 'read', signal ? { signal } : undefined);
    try { return (await handle.read(0, Number.MAX_SAFE_INTEGER, signal ? { signal } : undefined)).events; }
    finally { await handle.close(); }
  }

  pendingAttachmentDigests(id) { return this.pending.get(id) ?? new Set(); }

  protectedAttachmentDigests(selected) {
    const refs = new Set();
    if (this.uploads?.stagedFiles instanceof WeakMap) {
      for (const session of this.sessions.list()) {
        if (selected.has(session.id)) continue;
        const staged = this.uploads.stagedFiles.get(session);
        for (const digest of attachmentDigests(staged ? [...staged.values()] : [])) refs.add(digest);
      }
    }
    return refs;
  }

  // DSH's attachment store is shared across profiles/processes. It provides no
  // cross-process reference/GC transaction. Never assume this one corpus is
  // proof of global exclusivity, and never delete the entire attachment root.
  attachmentCollectionSafe() { return false; }
  async removeAttachments(digests) { return { files: 0, bytes: 0, kept: digests.size }; }

  async supplementalPaths(ids) {
    await this.spills.cleanup;
    const warnings = [];
    const roots = await this.spills.gatherRoots(message => warnings.push(message));
    if (warnings.length) throw new DeletionError('SPILL_SCAN_FAILED', 'Session spill roots could not be completely inspected.');
    const selected = new Set(ids);
    const hashes = new Set(ids.map(spillDirectoryName));
    for (const record of this.lastRecords) {
      if (!selected.has(record.header.id) && hashes.has(spillDirectoryName(record.header.id))) throw new DeletionError('SPILL_COLLISION', 'A surviving session shares this spill directory identity.');
    }
    const paths = [];
    for (const root of roots) {
      if (!isAbsolute(root.path)) throw new DeletionError('UNSAFE_PATH', 'Invalid spill root.');
      const stats = await lstat(root.path);
      if (stats.isSymbolicLink() || !stats.isDirectory()) throw new DeletionError('UNSAFE_SYMLINK', 'Unsafe spill root.');
      const canonical = await realpath(root.path);
      for (const id of ids) {
        const path = join(canonical, spillDirectoryName(id));
        this.protectWorkspace(path);
        paths.push({ root: canonical, path, depth: 1, sessionId: id });
      }
    }
    return paths;
  }

  fileIdentity(path) { return nativePathIdentity(path); }
  lockTargets(targets) { return lockOwnedTrees(targets); }
  prepareIndexErase() { return prepareOwnedSearchErase(this.query); }
  finishIndexErase(ids) { return finishOwnedSearchErase(this.query, ids); }

  markDeleted(id) {
    this.deleted.add(id);
    this.persistence.coldLogMemo.delete(id);
    this.persistence.migrationPreparations.delete(id);
  }

  async purgeSessionData(id) {
    this.persistence.coldLogMemo.delete(id);
    this.persistence.migrationPreparations.delete(id);
    this.query._observations.cache.delete(id);
    await purgeOwnedScheduleRows(this.schedule, id);
    await this.table.delete(id); // serial KV queue drains all earlier puts
  }

  async removeReferences(ids) {
    const removed = new Set(ids);
    for (const workspace of this.workspaces.list()) for (const id of ids) await workspace.detachSession(id);
    for (const id of ids) {
      this.workspaces.headers.delete(id);
      this.workspaces.sessionPaths.delete(id);
      this.workspaces.missingSessionPaths.delete(id);
      this.workspaces.invalidSessionPaths.delete(id);
      await this.workspaces.unarchiveSession(id);
      await this.workspaces.unpinSession(id);
    }
    // Public detachSession keeps the workspace record and its project directory.
    for (const workspace of this.workspaces.list()) {
      if (workspace.sessionIds.some(id => removed.has(id))) throw new DeletionError('REFERENCES_REMAIN', 'A workspace still lists a deleted session.');
    }
  }

  async verifyDeleted(id) {
    if ((await this.schedule.catalog()).some(row => scheduleSessionId(row) === id)) throw new DeletionError('SCHEDULE_REMAINS', 'Session-targeted reminder records remain.');
    if (this.isLive(id) || await this.persistence.stat(id) || await this.sessionPath(id) || this.table.get(id) !== undefined) {
      throw new DeletionError('DELETE_INCOMPLETE', 'Session records or projection cache still exist.');
    }
  }

  notifyDeleted(ids) { for (const id of ids) this.root.emit('api-session/removed', id); }
  warn(message) { this.root.logger.warn(message); }

  async dispose() {
    for (const restore of this.restorers.splice(0).reverse()) restore();
    this.handles.clear();
    this.pending.clear();
    this.closedEmpty.clear();
    this.starting.clear();
  }
}
