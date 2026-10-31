window.__ModuleLoader__.load({
  id: 'dsh-session-delete-button',
  factory(require) {
    const React = require('react');
    const { Tooltip } = require('@deepseek-ai/dsh-client-ui-primitives');
    const h = React.createElement;
    /** Pure, shared wire contract. The Client build embeds this exact function. */
function makeRemoteContribution() {
  const packageName = 'dsh-session-delete-button';
  const closedRequest = fields => ({
    parse(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Request must be a JSON object.');
      const keys = Object.keys(input);
      if (keys.length !== fields.length || keys.some(key => !fields.includes(key))) throw new TypeError('Unexpected or missing request fields.');
      const result = {};
      for (const field of fields) {
        if (typeof input[field] !== 'string' || !input[field].length || input[field].length > 512 || input[field].includes('\0')) {
          throw new TypeError(`${field} must be a non-empty bounded string.`);
        }
        result[field] = input[field];
      }
      return result;
    },
  });
  const jsonObject = {
    parse(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Result must be a JSON object.');
      const seen = new Set();
      const visit = (value, depth) => {
        if (depth > 40) throw new TypeError('JSON result is too deeply nested.');
        if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
        if (typeof value === 'number' && Number.isFinite(value)) return;
        if (!value || typeof value !== 'object' || seen.has(value)) throw new TypeError('Result must contain only acyclic JSON values.');
        if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
          throw new TypeError('Result must contain plain JSON objects.');
        }
        seen.add(value);
        for (const child of Object.values(value)) visit(child, depth + 1);
        seen.delete(value);
      };
      visit(input, 0);
      return input;
    },
  };
  const codec = (name, schema) => ({ mode: 'strict', typeSymbol: `${packageName}#${name}`, create: () => schema });
  const fields = { prepare: ['sessionId'], delete: ['sessionId', 'token'] };
  const descriptors = Object.entries(fields).map(([method, requestFields]) => ({
    id: `${packageName}#sessionRecords/${method}`,
    service: 'sessionRecords', namespace: 'sessionRecords', method,
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: codec(`${method}Request`, closedRequest(requestFields)) }],
    result: codec('JsonObject', jsonObject),
  }));
  return { package: packageName, descriptors };
}

    const ns = 'dsh-session-delete-button';
    const dictionaries = {
      zh: {
        delete: '删除会话', heading: '删除会话', loading: '正在核对删除范围…', deleting: '正在删除会话数据…',
        tooltip: '仅删除会话信息，保留工作区文件', running: '正在运行的不能删除',
        counts: '会话 {sessions} 个 · 子会话 {children} 个 · 当前活动 {live} 个',
        files: '日志目录内 {files} 个文件，约 {size}',
        cancel: '取消', confirm: '确认删除', close: '关闭', retry: '重新核对',
        complete: '会话数据已删除', partial: '删除未全部完成', failed: '删除失败',
        removed: '已移除 {count} 个会话和 {files} 个文件。',
        failureHint: '请查看下面的原因；未完成的删除不会显示为成功。',
        error: '操作失败：{message}',
      },
      en: {
        delete: 'Delete session', heading: 'Delete session', loading: 'Checking the deletion scope…', deleting: 'Removing session data…',
        tooltip: 'Delete session data only; keep workspace files', running: 'Running sessions cannot be deleted',
        counts: '{sessions} sessions · {children} children · {live} currently active',
        files: '{files} log-directory files, approximately {size}',
        cancel: 'Cancel', confirm: 'Confirm deletion', close: 'Close', retry: 'Check again',
        complete: 'Session data removed', partial: 'Deletion is incomplete', failed: 'Deletion failed',
        removed: 'Removed {count} sessions and {files} files.',
        failureHint: 'See the reason below. An incomplete deletion is not treated as success.',
        error: 'Operation failed: {message}',
      },
    };
    const css = `
      .ds-session-delete-action{display:inline-flex;flex-shrink:0}
      .ds-session-delete-button{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:4px;flex-shrink:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-state-error-primary);cursor:pointer;font:inherit}
      .ds-session-delete-button:hover{background:var(--dsw-alias-bg-layer-2)}
      .ds-session-delete-button:disabled{opacity:.45;cursor:default;pointer-events:none}
      .ds-session-delete-dialog{pointer-events:auto;box-sizing:border-box;width:min(480px,calc(100vw - 32px));max-height:86dvh;padding:24px;margin:auto;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:14px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);box-shadow:0 16px 56px #0005;font:inherit}
      .ds-session-delete-dialog::backdrop{background:transparent;backdrop-filter:none}
      .ds-session-delete-dialog h2{font-size:18px;line-height:1.45;margin:0 0 14px}.ds-session-delete-dialog p{line-height:1.65;margin:10px 0}
      .ds-session-delete-warning{color:var(--dsw-alias-state-error-primary);font-weight:600}.ds-session-delete-secondary{color:var(--dsw-alias-label-secondary);font-size:12px}
      .ds-session-delete-info{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:12px;background:var(--dsw-alias-bg-base);overflow-wrap:anywhere}
      .ds-session-delete-info strong{display:block;margin-bottom:6px}.ds-session-delete-info code{font-size:11px;display:block;white-space:pre-wrap;overflow-wrap:anywhere}
      .ds-session-delete-controls{display:flex;justify-content:flex-end;flex-wrap:wrap;gap:8px;margin-top:20px}.ds-session-delete-controls button{padding:8px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer}
      .ds-session-delete-controls .ds-session-delete-danger{background:var(--dsw-alias-state-error-primary);color:white;border-color:transparent}.ds-session-delete-controls button:disabled{opacity:.45;cursor:default}
      .ds-session-delete-dialog :focus-visible,.ds-session-delete-button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
      .ds-session-delete-errors{font-size:12px;max-height:150px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-state-error-primary)}
      @media(max-width:480px){.ds-session-delete-dialog{padding:18px}.ds-session-delete-controls button{flex:1}}
    `;
    function TrashIcon() {
      return h('svg', { width:18, height:18, viewBox:'0 0 24 24', fill:'none', stroke:'currentColor', strokeWidth:1.7, strokeLinecap:'round', strokeLinejoin:'round', 'aria-hidden':true },
        h('path',{d:'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7'}));
    }
    function size(bytes) { return bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes/1024).toFixed(1)} KiB` : `${(bytes/1048576).toFixed(1)} MiB`; }
    function runningInFamily(list, statuses, sessionId, visited = new Set()) {
      if (!sessionId || visited.has(sessionId)) return false;
      visited.add(sessionId);
      if ((statuses.get(sessionId)?.running ?? list.byId[sessionId]?.running) === true) return true;
      return (list.projectionsBySession[sessionId]?.values.subagentCatalog ?? []).some(child => runningInFamily(list, statuses, child.id, visited));
    }
    return {
      inject: ['slots', 'remote', 'locale'],
      async apply(ctx) {
        const unmountRemote = await ctx.remote.$mount(makeRemoteContribution());
        ctx.effect(() => unmountRemote, 'sessionRecords.remoteMount');
        await ctx.inject(['remote.sessionRecords'], ctx => {
        const records = ctx.remote.sessionRecords;
        for (const [language, dictionary] of Object.entries(dictionaries)) ctx.effect(() => ctx.locale.register(ns, language, dictionary), `sessionRecords.locale.${language}`);
        const translate = ctx.locale.bind(ns);
        const t = (key, values = {}) => Object.entries(values).reduce((text,[name,value]) => text.replaceAll(`{${name}}`, String(value)), translate(key));
        const subscribers = new Set();
        let state = { open:false, stage:'idle' };
        let generation = 0;
        let alive = true;
        const snapshot = () => state;
        const subscribe = listener => { subscribers.add(listener); return () => subscribers.delete(listener); };
        const set = patch => { state = { ...state, ...patch }; for (const listener of subscribers) listener(); };
        const useState = () => React.useSyncExternalStore(subscribe, snapshot, snapshot);
        const useLocale = () => React.useSyncExternalStore(listener => ctx.locale.subscribe(listener), () => ctx.locale.getSnapshot(), () => ctx.locale.getSnapshot());
        const dismiss = () => { generation++; set({ open:false, stage:'idle', plan:null, result:null, error:null }); };
        const close = () => { if (state.stage !== 'deleting') dismiss(); };
        const invoke = async (method, request) => {
          const reply = await records[method](request);
          if (!reply.ok) throw new Error(`${reply.error.message} (${reply.error.code})`);
          return reply.value;
        };
        const open = async (sessionId, displayTitle) => {
          const ticket = ++generation;
          set({ open:true, sessionId, displayTitle, stage:'loading', plan:null, result:null, error:null });
          try {
            const plan = await invoke('prepare', { sessionId });
            if (alive && ticket === generation) set({ stage:'confirm', plan });
          } catch (error) { if (alive && ticket === generation) set({ stage:'error', error:String(error.message ?? error) }); }
        };
        const remove = async () => {
          const plan = state.plan;
          if (state.stage !== 'confirm' || !plan) return;
          set({ stage:'deleting', error:null });
          try {
            const result = await invoke('delete', { sessionId:plan.sessionId, token:plan.token });
            if (alive) {
              if (result.status === 'deleted') dismiss();
              else set({ stage:'result', result });
            }
          } catch (error) { if (alive) set({ stage:'error', error:String(error.message ?? error) }); }
        };
        ctx.effect(() => () => { alive=false; generation++; subscribers.clear(); }, 'sessionRecords.clientState');
        function RowAction(props) {
          useLocale();
          const current = useState();
          const allowed = props.useSessionAccess(props.sessionId, 'sessionRecords/delete');
          const canPrepare = props.useRemoteAccess('sessionRecords/prepare');
          const list = props.useSessions(snapshot => snapshot);
          const statuses = props.useSessionStatus(snapshot => snapshot);
          if (!allowed || !canPrepare) return null;
          const running = runningInFamily(list, statuses, props.sessionId);
          const disabled = running || current.stage === 'deleting';
          const tooltip = t(running ? 'running' : 'tooltip');
          return h(Tooltip, { label:tooltip, side:'bottom', align:'end', delayMs:500, portal:true },
            h('span', { className:'ds-session-delete-action', onClick:event => event.stopPropagation() },
              h('button', { type:'button', className:'ds-session-delete-button', 'aria-label':`${t('delete')}: ${props.displayTitle || props.sessionId}`, 'aria-description':tooltip, 'aria-haspopup':'dialog', disabled,
                onClick:() => { if (!disabled) open(props.sessionId, props.displayTitle); } }, h(TrashIcon))));
        }
        function Overlay(props) {
          const current = useState();
          useLocale();
          const list = props.useSessions(snapshot => snapshot);
          const statuses = props.useSessionStatus(snapshot => snapshot);
          const running = runningInFamily(list, statuses, current.sessionId);
          const dialog = React.useRef(null);
          const cancel = React.useRef(null);
          React.useEffect(() => {
            if (current.open && !dialog.current.open) { dialog.current.showModal(); cancel.current?.focus(); }
            else if (!current.open && dialog.current.open) dialog.current.close();
          }, [current.open, current.sessionId, current.plan?.token]);
          React.useEffect(() => () => { if (dialog.current?.open) dialog.current.close(); }, []);
          const plan = current.plan;
          const result = current.result;
          const busy = current.stage === 'deleting';
          const confirmStage = current.stage === 'confirm';
          const heading = result ? t(result.status === 'deleted' ? 'complete' : 'partial') : current.stage === 'error' ? t('failed') : t('heading');
          return h(React.Fragment, null, h('style', null, css),
            h('dialog', { ref:dialog, className:'ds-session-delete-dialog', 'aria-labelledby':'ds-session-delete-heading', 'aria-describedby':'ds-session-delete-description', onCancel:event => { event.preventDefault(); close(); }, onClose:() => { if (!busy && current.open) close(); } },
              h('h2', { id:'ds-session-delete-heading' }, heading),
              h('div', { id:'ds-session-delete-description', 'aria-live':'polite' },
                current.stage === 'loading' ? h('p', null, t('loading')) : null,
                busy ? h('p', { role:'status' }, t('deleting')) : null,
                plan && !result ? h('div', { className:'ds-session-delete-info' },
                  h('strong', null, current.displayTitle || plan.title), h('code', null, plan.sessionId),
                  h('p', null, t('counts',{sessions:plan.sessionCount,children:plan.childCount,live:plan.liveCount})),
                  h('p', { className:'ds-session-delete-secondary' }, t('files',{files:plan.fileCount,size:size(plan.bytes)}))) : null,
                result ? h('div', null, h('p', null, t('removed',{count:result.deletedSessionIds?.length ?? 0,files:result.deletedFiles ?? 0})),
                  result.status !== 'deleted' ? h('p', { className:'ds-session-delete-warning' }, t('failureHint')) : null,
                  result.errors?.length ? h('pre', { className:'ds-session-delete-errors', role:'alert' }, result.errors.map(error => `${error.stage}: ${error.message}${error.path ? `\n${error.path}` : ''}`).join('\n')) : null) : null,
                current.error ? h('div', { role:'alert' }, h('p', { className:'ds-session-delete-warning' }, t('failureHint')), h('p', { className:'ds-session-delete-errors' }, t('error',{message:current.error}))) : null),
              h('div', { className:'ds-session-delete-controls' },
                current.stage === 'error' ? h('button', { type:'button', onClick:() => open(current.sessionId,current.displayTitle) }, t('retry')) : null,
                h('button', { type:'button', ref:cancel, disabled:busy, onClick:close }, t(result || current.stage === 'error' ? 'close' : 'cancel')),
                confirmStage ? h('button', { type:'button', className:'ds-session-delete-danger', disabled:running, title:running ? t('running') : undefined, onClick:() => { if (!running) remove(); } }, t('confirm')) : null)));
        }
        for (const [slot,id,order,component] of [
          ['sidebar.workspaces.session.row.action','dsh-session-delete-button.row.simple-confirm-v3',150,RowAction],
          ['shell.overlay','dsh-session-delete-button.confirm.simple-confirm-v3',200,Overlay],
        ]) ctx.slots.inject(slot, () => ctx.slots.register({ name:slot, id, order, label:() => t('delete') }, component));
        });
      },
    };
  },
});
