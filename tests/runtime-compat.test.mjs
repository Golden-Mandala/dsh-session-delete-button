import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { SessionStore } from '@deepseek-ai/dsh-session';
import { ScheduleService, createAfterScheduleRecord, scheduleDomain } from '@deepseek-ai/dsh-schedule';
import { lifecycle } from '../core.js';
import { RuntimeAdapter, original, findLifecycleDisposer, scheduleSessionId,
  fenceScheduleRecordWrites, purgeOwnedScheduleRows } from '../runtime-adapter.js';

// Official runtime classes and decoders, but only new in-memory contexts and
// synthetic records: never load a profile, start a timer, or dispatch a reminder.
const taskSchema = scheduleDomain.tables.tasks.valueSchema;
const now = Date.UTC(2026, 10, 7);
const makeTask = (id, target = { kind: 'session', sessionId: 'main' }, extra = {}) => taskSchema.parse({
  record: createAfterScheduleRecord(id, 'FIXTURE ONLY - DO NOT DELIVER', 60, now, 'Fixture reminder'),
  target, status: 'paused', ...extra,
});

function scheduleFixture(rows, fail = false) {
  const values = new Map(rows.map(task => [task.record.id, task]));
  const calls = [];
  const table = {
    entries: () => values.entries(),
    async deleteMany(keys) {
      calls.push(['deleteMany', [...keys]]);
      if (fail) throw new Error('fixture atomic write failed');
      let count = 0;
      for (const key of keys) if (values.delete(key)) count++;
      return count;
    },
  };
  const schedule = {
    chain: Promise.resolve(), stopping: false,
    serialize: ScheduleService.prototype.serialize,
    removeRows: ScheduleService.prototype.removeRows,
    async getDomain() { return { table: name => { assert.equal(name, 'tasks'); return table; } }; },
    emitChanged() { calls.push(['changed']); },
    runtime: { requestDrive() { calls.push(['drive']); } },
  };
  return { schedule, values, calls, table };
}

function activityFixture(tasks, executing = new Set()) {
  return {
    starting: new Map(), persistence: { tracker: { writers: new Map() } },
    agents: { get() {} }, ctx: { get() {} },
    scheduleDomain: { table: () => ({ entries: () => tasks.map(task => [task.record.id, task]) }) },
    schedule: { runtime: { isExecutionActive: id => executing.has(id) } },
  };
}

test('integration dependencies match the exact audited DSH and Cordis versions', async () => {
  for (const name of ['dsh-session', 'dsh-schedule', 'dsh-typert-protocol']) {
    const manifest = JSON.parse(await readFile(new URL(import.meta.resolve(`@deepseek-ai/${name}/package.json`)), 'utf8'));
    assert.equal(manifest.version, '0.2.2-rc.1');
  }
  const cordis = JSON.parse(await readFile(new URL(import.meta.resolve('@deepseek-ai/cordis/package.json')), 'utf8'));
  assert.equal(cordis.version, '4.1.0');
});

test('real DSH SessionStore refuses pending publication and permits completed quiet detachment', async t => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(SessionStore);
  const sessions = original(root.get('sessions'));
  const session = sessions.prepare('fixture-publication');
  const detach = sessions.enter(session);
  t.after(detach);
  const adapter = { sessions };
  assert.equal(sessions.liveEntryFor(session).announcement, 'pending');
  assert.throws(() => RuntimeAdapter.prototype.sessionEntry.call(adapter, session.id), { code: 'UNSUPPORTED_LIFECYCLE' });
  sessions.announce(session);
  const entry = RuntimeAdapter.prototype.sessionEntry.call(adapter, session.id);
  assert.equal(entry.announcement, 'complete');
  sessions.detachEntered(entry);
  assert.equal(sessions.get(session.id), undefined);
});

test('real DSH announcement dispatch cannot be detached reentrantly', async t => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  await root.plugin(SessionStore);
  const sessions = original(root.get('sessions'));
  const session = sessions.prepare('fixture-dispatch');
  t.after(sessions.enter(session));
  let observed = false;
  root.on('session/created', () => {
    observed = true;
    assert.equal(sessions.liveEntryFor(session).announcement, 'dispatching');
    assert.throws(() => RuntimeAdapter.prototype.sessionEntry.call({ sessions }, session.id), { code: 'UNSUPPORTED_LIFECYCLE' });
  });
  sessions.announce(session);
  assert.equal(observed, true);
  assert.equal(sessions.get(session.id), session);
});

test('real Cordis 4.1 owner ledger runs the complete lifecycle wrapper exactly once', async t => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  let loopCtx;
  const calls = [];
  await root.plugin({ apply(ctx) { loopCtx = ctx; } });
  await root.plugin({ apply(ctx) {
    ctx.effect(function* () {
      const scope = loopCtx.effect(() => () => { calls.push('scope'); }, 'agentLoop.scope(fixture-owner)');
      yield async () => { calls.push('owner'); await scope(); };
    }, 'agentLoop.lifecycle(fixture-owner)');
  } });
  const dispose = findLifecycleDisposer(root, { runtime: { ctx: loopCtx } }, 'fixture-owner');
  await dispose();
  await dispose();
  assert.deepEqual(calls, ['owner', 'scope']);
  assert.throws(() => findLifecycleDisposer(root, { runtime: { ctx: loopCtx } }, 'fixture-owner'), { code: 'UNSUPPORTED_LIFECYCLE' });
});

test('official v2 decoder normalizes legacy reminders before target-based ownership checks', () => {
  assert.equal(scheduleDomain.version, 2);
  assert.deepEqual(scheduleDomain.compatibleVersions, [1]);
  const legacy = taskSchema.parse({ record: makeTask('legacy').record, sessionId: 'main', status: 'inactive' });
  assert.equal(legacy.sessionId, undefined);
  assert.deepEqual(legacy.target, { kind: 'session', sessionId: 'main' });
  assert.equal(legacy.status, 'ended');
  assert.equal(scheduleSessionId(legacy), 'main');
  const reserved = makeTask('reserved', { kind: 'new_once', create: {} });
  assert.match(scheduleSessionId(reserved), /^session-schedule-/);
  assert.equal(scheduleSessionId(makeTask('global', { kind: 'new', create: {} }, { involvedSessionIds: ['main'] })), undefined);
  assert.throws(() => scheduleSessionId({ sessionId: 'main' }), { code: 'UNSUPPORTED_SCHEDULE' });
});

test('v2 write fence permits reserved and independent new-session tasks without requiring existing sessions', async () => {
  const backing = new Map(), checked = [];
  const unit = { async putRecord(table, key, value) { backing.set(`${table}:${key}`, value); } };
  const restore = fenceScheduleRecordWrites(unit, new Set(), new Set(), async id => { checked.push(id); return id === 'present'; });
  try {
    await unit.putRecord('tasks', 'once', makeTask('once', { kind: 'new_once', sessionId: 'not-created', create: {} }));
    await unit.putRecord('tasks', 'new', makeTask('new', { kind: 'new', create: {} }));
    assert.deepEqual(checked, []);
    await unit.putRecord('tasks', 'present', makeTask('present', { kind: 'session', sessionId: 'present' }));
    await assert.rejects(unit.putRecord('tasks', 'missing', makeTask('missing')), { code: 'MISSING_SESSION' });
    assert.deepEqual(checked, ['present', 'main']);
    assert.equal(backing.size, 3);
  } finally { restore(); }
});

test('v2 write fence rejects targeted or pending resurrection but does not equate involvement with ownership', async () => {
  const values = new Map(), blocked = new Set(['main']), deleted = new Set(['gone']);
  const unit = { async putRecord(table, key, value) { values.set(`${table}:${key}`, value); } };
  const restore = fenceScheduleRecordWrites(unit, blocked, deleted, async () => true);
  try {
    for (const id of ['main', 'gone']) {
      for (const kind of ['session', 'new_once']) {
        const task = makeTask(`${kind}-${id}`, kind === 'session' ? { kind, sessionId: id } : { kind, sessionId: id, create: {} });
        await assert.rejects(unit.putRecord('tasks', task.record.id, task), { code: 'SESSION_DELETING' });
      }
      const pending = makeTask(`pending-${id}`, { kind: 'new', create: {} }, { pendingDelivery: { targetSessionId: id } });
      await assert.rejects(unit.putRecord('tasks', pending.record.id, pending), { code: 'SESSION_DELETING' });
    }
    const independent = makeTask('independent', { kind: 'new', create: {} }, { involvedSessionIds: ['main', 'gone'] });
    await unit.putRecord('tasks', independent.record.id, independent);
    await unit.putRecord('other-table', 'unrelated', { sessionId: 'main' });
    await assert.rejects(unit.putRecord('tasks', 'future', { target: { kind: 'unknown' } }), { code: 'UNSUPPORTED_SCHEDULE' });
    assert.equal(values.size, 2);
  } finally { restore(); }
});

test('v2 write fence rechecks deletion after an awaited existence lookup, before memory reinsertion', async () => {
  const gate = Promise.withResolvers(), blocked = new Set(), backing = new Map(), memory = new Map();
  const unit = { async putRecord(_table, key, value) { backing.set(key, value); } };
  const restore = fenceScheduleRecordWrites(unit, blocked, new Set(), () => gate.promise);
  try {
    const task = makeTask('queued');
    const write = (async () => { await unit.putRecord('tasks', 'queued', task); memory.set('queued', task); })();
    const rejected = assert.rejects(write, { code: 'SESSION_DELETING' });
    blocked.add('main'); gate.resolve(true); await rejected;
    assert.equal(backing.size, 0); assert.equal(memory.size, 0);
  } finally { gate.resolve(true); restore(); }
});

test('v2 purge uses the official owner batch and preserves other targets and independent Host tasks', async () => {
  const tasks = [makeTask('own'), makeTask('reserved', { kind: 'new_once', sessionId: 'main', create: {} }),
    makeTask('other', { kind: 'session', sessionId: 'other' }, { involvedSessionIds: ['main'] }),
    makeTask('global', { kind: 'new', create: {} }, { involvedSessionIds: ['main'] })];
  const f = scheduleFixture(tasks);
  assert.equal(await purgeOwnedScheduleRows(f.schedule, 'main'), 2);
  assert.deepEqual([...f.values.keys()], ['other', 'global']);
  assert.deepEqual(f.calls, [['deleteMany', ['own', 'reserved']], ['changed'], ['drive']]);
  assert.equal(await purgeOwnedScheduleRows(f.schedule, 'main'), 0);
  assert.equal(f.calls.length, 3);
});

test('v2 batch failure leaves owned rows intact and announces failure through the official owner', async () => {
  const f = scheduleFixture([makeTask('one'), makeTask('two')], true);
  await assert.rejects(purgeOwnedScheduleRows(f.schedule, 'main'), /fixture atomic write failed/);
  assert.deepEqual([...f.values.keys()], ['one', 'two']);
  assert.deepEqual(f.calls, [['deleteMany', ['one', 'two']], ['changed']]);
});

test('unknown reminder target rejects the entire purge before any batch write', async () => {
  const f = scheduleFixture([makeTask('one'), { record: { id: 'unknown' }, target: { kind: 'future' } }]);
  await assert.rejects(purgeOwnedScheduleRows(f.schedule, 'main'), { code: 'UNSUPPORTED_SCHEDULE' });
  assert.equal(f.calls.length, 0); assert.equal(f.values.size, 2);
});

test('pending fresh-session deliveries block deletion even when their task is paused', () => {
  const pending = makeTask('pending', { kind: 'new', create: {} }, { pendingDelivery: { targetSessionId: 'main' } });
  assert.throws(() => RuntimeAdapter.prototype.assertInactive.call(activityFixture([pending]), ['main']), { code: 'SCHEDULE_PENDING' });
  RuntimeAdapter.prototype.assertInactive.call(activityFixture([pending]), ['other']);
});

test('v2 scheduled work and manual executions block deletion without blocking independent destinations', () => {
  const own = makeTask('own', undefined, { status: 'active' });
  assert.throws(() => RuntimeAdapter.prototype.assertInactive.call(activityFixture([own]), ['main']), { code: 'SESSION_RUNNING' });
  const paused = makeTask('manual');
  assert.throws(() => RuntimeAdapter.prototype.assertInactive.call(activityFixture([paused], new Set(['manual'])), ['main']), { code: 'SESSION_RUNNING' });
  const independent = makeTask('new', { kind: 'new', create: {} }, { involvedSessionIds: ['main'], status: 'active' });
  RuntimeAdapter.prototype.assertInactive.call(activityFixture([independent]), ['main']);
});

test('final verification detects v2 session targets rather than obsolete top-level sessionId', async () => {
  let rows = [makeTask('own')];
  const adapter = { schedule: { async catalog() { return rows; } }, isLive: () => false,
    persistence: { async stat() {} }, async sessionPath() { return null; }, table: { get() {} } };
  await assert.rejects(RuntimeAdapter.prototype.verifyDeleted.call(adapter, 'main'), { code: 'SCHEDULE_REMAINS' });
  rows = [makeTask('other', { kind: 'session', sessionId: 'other' }, { involvedSessionIds: ['main'] })];
  await RuntimeAdapter.prototype.verifyDeleted.call(adapter, 'main');
});

test('deletion identity includes v4 seed, parent and delegation metadata', () => {
  const header = { id: 'main', version: 4, createdAt: 123, isSeeded: false };
  for (const patch of [{ parentSession: 'other' }, { isSeeded: true }, { delegationDepth: 1 }, { version: 5 }]) {
    assert.notEqual(lifecycle(header), lifecycle({ ...header, ...patch }));
  }
});
