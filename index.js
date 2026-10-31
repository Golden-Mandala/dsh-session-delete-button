import { randomBytes } from 'node:crypto';
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { DeletionError, SessionDeletionEngine } from './core.js';
import { RuntimeAdapter, original } from './runtime-adapter.js';
import { makeRemoteContribution } from './remote-contract.js';

export const name = 'dsh-session-delete-button';
export const inject = ['typert', 'tools', 'userQuestions', 'sessionPersistence', 'sessionQuery', 'agentLoop',
  'agents', 'sessions', 'workspaceRegistry', 'sessionProjectionCache', 'storageDomain', 'spillStore', 'schedule'];

function remoteFailure(error) {
  if (error instanceof RemoteError) throw error;
  throw new RemoteError(`dsh-session-delete-button/${(error.code ?? 'failed').toLowerCase().replaceAll('_', '-')}`,
    String(error.message ?? error), error instanceof DeletionError ? error.details : {});
}

export async function apply(ctx, config = {}) {
  if (Object.keys(config).length) throw new Error('dsh-session-delete-button has no configurable deletion paths or confirmation bypasses.');
  const adapter = new RuntimeAdapter(ctx);
  ctx.effect(() => () => adapter.dispose(), 'sessionRecords.runtimeAdapter');
  await adapter.preflight();
  adapter.installGuards();
  const engine = new SessionDeletionEngine(adapter);
  const contribution = makeRemoteContribution();
  const plans = new Map();
  const schemas = new Map(contribution.descriptors.map(descriptor => [descriptor.method, descriptor.parameters[0].codec.create()]));

  class SessionRecords extends TypertRemoteService {
    constructor(context) { super(context, 'sessionRecords'); }
    owner() {
      const invocation = this.ctx.invocation;
      if (invocation?.peer.principal.kind !== 'owner') throw new RemoteError('dsh-session-delete-button/owner-only', 'Only the signed-in owner can permanently delete sessions.', {});
      return invocation;
    }
    async prepare(input) {
      try {
        const invocation = this.owner();
        const { sessionId } = schemas.get('prepare').parse(input);
        const plan = await engine.preview(sessionId, invocation.signal);
        const now = Date.now();
        for (const [token, record] of plans) if (record.expiresAt < now || record.peer === original(invocation.peer) && record.plan.sessionId === sessionId) plans.delete(token);
        if (plans.size >= 64) plans.delete(plans.keys().next().value);
        const token = randomBytes(32).toString('base64url');
        const expiresAt = now + 180000;
        plans.set(token, { plan, peer: original(invocation.peer), expiresAt });
        return { ...plan.summary, token, expiresAt, attachmentPolicy: 'preserve-unproven-shared-store' };
      } catch (error) { return remoteFailure(error); }
    }
    async delete(input) {
      try {
        const invocation = this.owner();
        const request = schemas.get('delete').parse(input);
        const record = plans.get(request.token);
        if (!record || record.expiresAt < Date.now() || record.peer !== original(invocation.peer) || record.plan.sessionId !== request.sessionId) {
          throw new DeletionError('CONFIRMATION_EXPIRED', 'Confirmation expired or belongs to another connection. Open the confirmation again.');
        }
        plans.delete(request.token); // single use, including failure paths
        return await engine.delete(record.plan, () => true, { signal: invocation.signal });
      } catch (error) { return remoteFailure(error); }
    }
  }
  const service = new SessionRecords(ctx);
  for (const method of ['prepare', 'delete']) {
    Remote({ resources: { session: request => request.sessionId } })(SessionRecords.prototype[method], {
      kind: 'method', name: method, static: false, private: false,
      addInitializer: initialize => initialize.call(service),
    });
  }
  ctx.typert.register({ package: contribution.package, face: 'host', schemas: [],
    model: { services: [], events: [], objects: [] }, invocations: contribution.descriptors });

  ctx.tools.register({
    name: 'session_records', deferLoading: true,
    description: 'Preview or permanently delete another DSH session and its owned subagents. Deletion asks the human. Project files and independent forks are preserved. Use the sidebar to delete the calling session or its ancestors.',
    parameters: { type: 'object', properties: {
      session_id: { type: 'string', description: 'Exact DSH session id.' },
      action: { type: 'string', enum: ['preview', 'delete'], description: 'Preview by default; delete requests human confirmation.' },
    }, required: ['session_id'], additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      const plan = await engine.preview(args.session_id, exec.signal);
      if ((args.action ?? 'preview') === 'preview') return { status: 'preview', ...plan.summary, attachmentPolicy: 'preserve-unproven-shared-store' };
      const agent = exec.agent;
      if (!agent || original(ctx.agents.get(agent.id)) !== original(agent) || agent.session.header.origin === 'subagent') {
        throw new DeletionError('HUMAN_OWNER_REQUIRED', 'Only an ordinary live agent can request the human’s deletion decision.');
      }
      const records = new Map(adapter.lastRecords.map(record => [record.header.id, record.header]));
      const selected = new Set(plan.identities.map(item => item.id));
      let header = agent.session.header;
      const visited = new Set();
      while (header && !visited.has(header.id)) {
        visited.add(header.id);
        if (selected.has(header.id) || selected.has(header.parentSession)) throw new DeletionError('CALLER_SESSION', 'Use the sidebar to delete this session or an ancestor.');
        header = records.get(header.parentSession);
      }
      const questionId = `delete-session-${randomBytes(8).toString('hex')}`;
      const confirm = '彻底删除 / Delete permanently';
      const answer = await ctx.userQuestions.ask({ agent, signal: exec.signal, questions: [{ id: questionId,
        header: '永久删除 / Permanent deletion',
        question: `确定彻底删除「${plan.summary.title}」及其 ${plan.summary.childCount} 个子会话吗？\nSession: ${plan.sessionId}\n将移除本地日志、缓存和专属临时文件，不可撤销。项目工作区、独立分叉及无法证明独占的共享附件对象会保留。`,
        options: [{ label: '取消 / Cancel', description: '保留所有会话记录 / Keep all records.' },
          { label: confirm, description: '真正移除会话数据，不是归档或仅移除列表引用 / Remove actual session data.' }],
      }] });
      const item = answer.answers.find(value => value.id === questionId);
      if (item?.selected.length !== 1 || item.selected[0] !== confirm || item.custom) return { status: 'cancelled', sessionId: plan.sessionId };
      return engine.delete(plan, () => true, { signal: exec.signal, callerSessionId: agent.session.id });
    },
  });
  ctx.effect(() => async () => { plans.clear(); await engine.dispose(); }, 'sessionRecords.quiescentDeletion');
  ctx.logger.info('dsh-session-delete-button active: Windows x64 / DSH 0.2.1-rc.5 adapter preflight passed. Running sessions are protected. No session was deleted during activation.');
}
