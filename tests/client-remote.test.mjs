import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Context, Service } from '@deepseek-ai/cordis';

class Remote extends Service {
  constructor(ctx) { super(ctx, 'remote'); }
  get sessionRecords() { return this.ctx['remote.sessionRecords']; }
}

test('Cordis 4.0.5 rejects parent namespace access, permits injected child calls, and tears down on withdrawal', async t => {
  const cordisPackage = JSON.parse(await readFile(new URL(import.meta.resolve('@deepseek-ai/cordis/package.json')), 'utf8'));
  assert.equal(cordisPackage.version, '4.0.5');

  const root = new Context();
  t.after(() => root.fiber.dispose());
  const calls = [];
  let injectedChild;
  let childTeardowns = 0;
  const oldError = {
    name: 'Error',
    message: 'cannot get property "remote.sessionRecords" without inject',
  };

  await root.plugin(Remote);
  const namespace = await root.plugin({
    apply(ctx) {
      ctx.provide('remote.sessionRecords', {
        async prepare(request) { calls.push(request); return { ok: true, value: { sessionId: request.sessionId } }; },
      });
    },
  });
  const consumer = await root.plugin({
    inject: ['remote'],
    async apply(ctx) {
      assert.throws(() => ctx.remote.sessionRecords, oldError);
      await ctx.inject(['remote.sessionRecords'], async child => {
        injectedChild = child;
        child.effect(() => () => { childTeardowns += 1; });
        const records = child.remote.sessionRecords;
        const reply = await records.prepare({ sessionId: 'fixture-only' });
        assert.deepEqual(reply, { ok: true, value: { sessionId: 'fixture-only' } });
      });
      // Injecting a child does not grant the parent access to the namespace.
      assert.throws(() => ctx.remote.sessionRecords, oldError);
    },
  });
  // Cordis 4 exposes Fiber.state, not isActive: ACTIVE = 2, PENDING = 0.
  assert.equal(consumer.state, 2);
  assert.equal(injectedChild.fiber.state, 2);
  assert.deepEqual(calls, [{ sessionId: 'fixture-only' }]);
  assert.equal(childTeardowns, 0);

  await namespace.dispose();
  assert.equal(root.get('remote.sessionRecords'), undefined);
  assert.equal(consumer.state, 2);
  assert.equal(injectedChild.fiber.state, 0);
  assert.equal(injectedChild.fiber.store, undefined);
  assert.equal(childTeardowns, 1);
  assert.throws(() => injectedChild.remote.sessionRecords, {
    name: 'Error',
    message: 'cannot get required service "remote.sessionRecords" in inactive context',
  });

  await consumer.dispose();
  assert.equal(injectedChild.fiber.uid, null);
  assert.equal(childTeardowns, 1);
  t.diagnostic('Installed Cordis 4.0.5 reproduced the exact old inject error; injected prepare succeeded; namespace withdrawal ran child cleanup exactly once.');
});
