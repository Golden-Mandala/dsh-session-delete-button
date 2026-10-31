import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function descendants(node) {
  if (Array.isArray(node)) return node.flatMap(descendants);
  if (!node || typeof node !== 'object') return [];
  return [node, ...descendants(node.children)];
}
function text(node) {
  if (Array.isArray(node)) return node.map(text).join('');
  if (node === null || node === undefined || node === false) return '';
  if (typeof node !== 'object') return String(node);
  return text(node.children);
}
function find(tree, predicate) { return descendants(tree).find(predicate); }
function button(tree, label) { return find(tree, node => node.type === 'button' && text(node) === label); }
function deleteButton(tree) { return find(tree, node => node.type === 'button' && node.props.className === 'ds-session-delete-button'); }

// Exercise the actual lazy Client factory with deterministic React-hook and
// browser-dialog fixtures. No live DSH records or destructive RPC are used.
async function fixture({ language = 'zh', running, statuses = new Map(), children = [], prepare } = {}) {
  const effects = [];
  const registrations = new Map();
  const calls = [];
  const list = { byId: { 'fixture-session': { running } }, projectionsBySession: { 'fixture-session': { values: { subagentCatalog: children } } } };
  const hooks = new Map();
  let activeHooks;
  let cursor = 0;
  let pendingEffects;
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      if (props?.ref && props.ref.current === null) {
        props.ref.current = type === 'dialog'
          ? { open: false, showModal() { this.open = true; }, close() { this.open = false; } }
          : { focused: false, focus() { this.focused = true; } };
      }
      return { type, props: props ?? {}, children };
    },
    useSyncExternalStore(_subscribe, snapshot) { return snapshot(); },
    useRef(initial) {
      const index = cursor++;
      return activeHooks[index] ??= { current: initial };
    },
    useEffect(callback, dependencies) {
      const index = cursor++;
      const previous = activeHooks[index];
      const changed = !previous || !dependencies || dependencies.some((value, i) => value !== previous.dependencies?.[i]);
      if (changed) pendingEffects.push(() => {
        previous?.cleanup?.();
        activeHooks[index] = { dependencies, cleanup: callback() };
      });
    },
    useState() { throw new Error('The simple confirmation must not require input or checkbox state.'); },
  };
  const primitives = { Tooltip: function Tooltip() {} };
  let plugin;
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load(contribution) { plugin = contribution.factory(name => {
    if (name === 'react') return React;
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives;
    throw new Error(`Unexpected browser dependency: ${name}`);
  }); } } } });
  const dictionaries = new Map();
  let removeReply = () => Promise.resolve({ ok: true, value: { status: 'deleted', deletedSessionIds: ['fixture-session'], deletedFiles: 1 } });
  const records = {
    async prepare(request) {
      calls.push({ method: 'prepare', request });
      if (prepare) return prepare(request);
      return { ok: true, value: { sessionId: request.sessionId, token: 'fixture-token', title: '111', sessionCount: 1, childCount: 0, liveCount: 1, fileCount: 1, bytes: 14643, independentForkCount: 2 } };
    },
    async delete(request) { calls.push({ method: 'delete', request }); return removeReply(request); },
  };
  const ctx = {
    remote: { sessionRecords: records, async $mount() { return () => {}; } },
    effect(callback) { effects.push(callback()); },
    async inject(dependencies, callback) { assert.deepEqual([...dependencies], ['remote.sessionRecords']); await callback(ctx); },
    locale: {
      register(namespace, locale, dictionary) { dictionaries.set(`${namespace}/${locale}`, dictionary); return () => {}; },
      bind(namespace) { return key => dictionaries.get(`${namespace}/${language}`)?.[key] ?? key; },
      subscribe() { return () => {}; },
      getSnapshot() { return language; },
    },
    slots: {
      inject(_slot, callback) { callback(); },
      register(options, component) { registrations.set(options.name, { options, component }); return () => {}; },
    },
  };
  await plugin.apply(ctx);
  const props = {
    sessionId: 'fixture-session', displayTitle: '111',
    useSessionAccess() { return true; }, useRemoteAccess() { return true; },
    useSessions(select) { return select(list); }, useSessionStatus(select) { return select(statuses); },
  };
  function render(slot) {
    const registration = registrations.get(slot);
    activeHooks = hooks.get(slot) ?? [];
    hooks.set(slot, activeHooks);
    cursor = 0;
    pendingEffects = [];
    const tree = registration.component(props);
    for (const callback of pendingEffects) callback();
    return tree;
  }
  const row = () => render('sidebar.workspaces.session.row.action');
  const overlay = () => render('shell.overlay');
  return {
    calls, list, statuses, props, row, overlay, registrations, tooltipComponent: primitives.Tooltip,
    setDeleteReply(callback) { removeReply = callback; },
    async open() { deleteButton(row()).props.onClick(); await flush(); return overlay(); },
    dispose() { for (const dispose of effects.reverse()) dispose?.(); },
  };
}

test('delete hover reuses the archive Tooltip, including disabled hover and portal placement', async () => {
  const ui = await fixture({ running: true });
  const tooltip = ui.row();
  assert.equal(tooltip.type, ui.tooltipComponent);
  assert.equal(tooltip.props.label, '正在运行的不能删除');
  assert.equal(tooltip.props.side, 'bottom');
  assert.equal(tooltip.props.align, 'end');
  assert.equal(tooltip.props.delayMs, 500);
  assert.equal(tooltip.props.portal, true);
  assert.equal(tooltip.children[0].type, 'span');
  assert.equal(deleteButton(tooltip).props.disabled, true);
  assert.equal(descendants(tooltip).some(node => Object.hasOwn(node.props, 'title')), false);
});

test('compact confirmation has exactly the requested summary, no secondary confirmation, and transparent unblurred backdrop', async () => {
  const ui = await fixture();
  const tree = await ui.open();
  const info = find(tree, node => node.props.className === 'ds-session-delete-info');
  assert.deepEqual(info.children.map(text), ['111', 'fixture-session', '会话 1 个 · 子会话 0 个 · 当前活动 1 个', '日志目录内 1 个文件，约 14.3 KiB']);
  assert.equal(descendants(tree).some(node => node.type === 'input' || node.type === 'label'), false);
  assert.equal(button(tree, '确认删除').props.disabled, false);
  assert.equal(button(tree, '取消').props.ref.current.focused, true);
  const css = text(find(tree, node => node.type === 'style'));
  assert.match(css, /::backdrop\{background:transparent;backdrop-filter:none\}/);
  assert.match(css, /button:disabled\{[^}]*pointer-events:none/);
  assert.doesNotMatch(text(tree), /不可撤销|保留 2 个独立分叉|共享附件|SSD|输入「|停止相关任务/);
  assert.equal(ui.registrations.get('sidebar.workspaces.session.row.action').options.order, 150);
  assert.equal(ui.calls.filter(call => call.method === 'delete').length, 0);
});

test('one explicit confirmation sends the prepared token once; no implicit deletion on opening or duplicate clicks', async () => {
  const ui = await fixture();
  const tree = await ui.open();
  assert.deepEqual(ui.calls.map(call => call.method), ['prepare']);
  const confirm = button(tree, '确认删除');
  confirm.props.onClick();
  confirm.props.onClick();
  await flush();
  assert.deepEqual(ui.calls.map(call => call.method), ['prepare', 'delete']);
  assert.equal(ui.calls[1].request.sessionId, 'fixture-session');
  assert.equal(ui.calls[1].request.token, 'fixture-token');
  const closed = ui.overlay();
  assert.equal(find(closed, node => node.type === 'dialog').props.ref.current.open, false);
  assert.equal(button(closed, '关闭'), undefined);
  assert.equal(button(closed, '确认删除'), undefined);
  assert.doesNotMatch(text(closed), /会话数据已删除|已移除 1 个会话/);
  assert.equal(deleteButton(ui.row()).props.disabled, false);
});

test('sessions without running status and archived idle sessions keep an enabled delete button and workspace-preservation hover', async () => {
  const ui = await fixture();
  ui.props.archived = true;
  const wrapper = ui.row();
  const action = deleteButton(wrapper);
  assert.equal(action.props.disabled, false);
  assert.equal(wrapper.props.label, '仅删除会话信息，保留工作区文件');
  assert.equal(action.props['aria-description'], wrapper.props.label);
  assert.equal(action.props.title, undefined);
  let stopped = false;
  wrapper.children[0].props.onClick({ stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);
  await ui.open();
  button(ui.overlay(), '确认删除').props.onClick();
  await flush();
  assert.equal(ui.calls.filter(call => call.method === 'delete').length, 1);
});

test('a running session is disabled, explains why on the hover wrapper, and cannot prepare even through its old click handler', async () => {
  const ui = await fixture({ running: true });
  const wrapper = ui.row();
  const action = deleteButton(wrapper);
  assert.equal(action.props.disabled, true);
  assert.equal(wrapper.props.label, '正在运行的不能删除');
  assert.equal(action.props.title, undefined);
  action.props.onClick();
  await flush();
  assert.equal(ui.calls.length, 0);
  ui.statuses.set('fixture-session', { running: false });
  assert.equal(deleteButton(ui.row()).props.disabled, false);
});

test('the live status stream overrides idle metadata; owned descendants are protected and cyclic catalogs do not recurse forever', async () => {
  const ui = await fixture({ running: false, children: [{ id: 'fixture-child' }] });
  ui.list.projectionsBySession['fixture-child'] = { values: { subagentCatalog: [{ id: 'fixture-session' }, { id: 'fixture-grandchild' }] } };
  ui.statuses.set('fixture-grandchild', { running: true });
  assert.equal(deleteButton(ui.row()).props.disabled, true);
  ui.statuses.set('fixture-grandchild', { running: false });
  assert.equal(deleteButton(ui.row()).props.disabled, false);
  ui.statuses.set('fixture-session', { running: true });
  assert.equal(deleteButton(ui.row()).props.disabled, true);
});

test('a session starting after the preview disables confirmation; returning to idle enables it again', async () => {
  const ui = await fixture({ running: false });
  await ui.open();
  ui.statuses.set('fixture-session', { running: true });
  const blocked = button(ui.overlay(), '确认删除');
  assert.equal(blocked.props.disabled, true);
  assert.equal(blocked.props.title, '正在运行的不能删除');
  blocked.props.onClick();
  await flush();
  assert.equal(ui.calls.filter(call => call.method === 'delete').length, 0);
  ui.statuses.set('fixture-session', { running: false });
  const ready = button(ui.overlay(), '确认删除');
  assert.equal(ready.props.disabled, false);
  ready.props.onClick();
  await flush();
  assert.equal(ui.calls.filter(call => call.method === 'delete').length, 1);
});

test('cancel and Escape do not delete, and a late preview cannot reopen a cancelled dialog', async () => {
  const pending = deferred();
  const ui = await fixture({ prepare: () => pending.promise });
  deleteButton(ui.row()).props.onClick();
  const loading = ui.overlay();
  const dialog = find(loading, node => node.type === 'dialog');
  let prevented = false;
  dialog.props.onCancel({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  pending.resolve({ ok: true, value: { sessionId: 'fixture-session', token: 'cancelled-token' } });
  await flush();
  const closed = ui.overlay();
  assert.equal(find(closed, node => node.type === 'dialog').props.ref.current.open, false);
  assert.equal(button(closed, '确认删除'), undefined);
  assert.equal(ui.calls.filter(call => call.method === 'delete').length, 0);

  const ready = await fixture();
  button(await ready.open(), '取消').props.onClick();
  assert.equal(find(ready.overlay(), node => node.type === 'dialog').props.ref.current.open, false);
  assert.equal(ready.calls.filter(call => call.method === 'delete').length, 0);
});

test('deletion in flight blocks dismissal and row actions; failures remain explicit rather than appearing successful', async () => {
  const ui = await fixture();
  const pending = deferred();
  ui.setDeleteReply(() => pending.promise);
  const tree = await ui.open();
  button(tree, '确认删除').props.onClick();
  const busy = ui.overlay();
  assert.equal(button(busy, '取消').props.disabled, true);
  assert.equal(deleteButton(ui.row()).props.disabled, true);
  button(busy, '取消').props.onClick();
  assert.equal(find(ui.overlay(), node => node.type === 'dialog').props.ref.current.open, true);
  pending.resolve({ ok: false, error: { code: 'SESSION_RUNNING', message: '正在运行的不能删除' } });
  await flush();
  const failure = ui.overlay();
  assert.equal(text(find(failure, node => node.type === 'h2')), '删除失败');
  assert.match(text(failure), /SESSION_RUNNING/);
  assert.equal(button(failure, '确认删除'), undefined);
  assert(button(failure, '重新核对'));
});

test('successful deletion closes automatically only after the asynchronous operation finishes', async () => {
  const ui = await fixture();
  const pending = deferred();
  ui.setDeleteReply(() => pending.promise);
  button(await ui.open(), '确认删除').props.onClick();
  const busy = ui.overlay();
  assert.equal(find(busy, node => node.type === 'dialog').props.ref.current.open, true);
  assert.equal(button(busy, '取消').props.disabled, true);
  pending.resolve({ ok: true, value: { status: 'deleted', deletedSessionIds: ['fixture-session'], deletedFiles: 1 } });
  await flush();
  const closed = ui.overlay();
  assert.equal(find(closed, node => node.type === 'dialog').props.ref.current.open, false);
  assert.equal(button(closed, '关闭'), undefined);
  assert.doesNotMatch(text(closed), /会话数据已删除|已移除 1 个会话/);
  assert.equal(ui.calls.filter(call => call.method === 'delete').length, 1);
  assert.equal(deleteButton(ui.row()).props.disabled, false);
});

test('partial deletion keeps the dialog and error details instead of closing as if successful', async () => {
  const ui = await fixture();
  ui.setDeleteReply(async () => ({ ok: true, value: {
    status: 'partial', deletedSessionIds: ['fixture-child'], deletedFiles: 1,
    errors: [{ stage: 'session-log', message: 'Fixture deletion failed', path: 'fixture-path' }],
  } }));
  button(await ui.open(), '确认删除').props.onClick();
  await flush();
  const partial = ui.overlay();
  assert.equal(find(partial, node => node.type === 'dialog').props.ref.current.open, true);
  assert.equal(text(find(partial, node => node.type === 'h2')), '删除未全部完成');
  assert.match(text(partial), /Fixture deletion failed/);
  assert.match(text(partial), /fixture-path/);
  assert.equal(button(partial, '确认删除'), undefined);
  button(partial, '关闭').props.onClick();
  assert.equal(find(ui.overlay(), node => node.type === 'dialog').props.ref.current.open, false);
});

test('English keeps the same simple confirmation and running-session rule', async () => {
  const ui = await fixture({ language: 'en', running: true });
  assert.equal(ui.row().props.label, 'Running sessions cannot be deleted');
  ui.list.byId['fixture-session'].running = false;
  assert.equal(ui.row().props.label, 'Delete session data only; keep workspace files');
  const tree = await ui.open();
  assert.equal(button(tree, 'Confirm deletion').props.disabled, false);
  assert.equal(descendants(tree).some(node => node.type === 'input'), false);
});
