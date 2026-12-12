import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile, lstat, rm, rename, symlink } from 'node:fs/promises';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import koffi from 'koffi';
import { SessionDeletionEngine, DeletionError, deletionFamily, inspectOwnedPath, attachmentDigests, spillDirectoryName } from '../core.js';
import { lockOwnedTrees, nativePathIdentity } from '../win32-delete.js';
import { RuntimeAdapter, findLifecycleDisposer, wrapMethod, fenceOwnedRecordWrites, purgeOwnedScheduleRows, prepareOwnedSearchErase, finishOwnedSearchErase } from '../runtime-adapter.js';
import { makeRemoteContribution } from '../remote-contract.js';

const base = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures');
await mkdir(base, { recursive: true });
const safe = path => { const rel = relative(base, resolve(path)); assert(rel && !rel.startsWith('..') && !isAbsolute(rel), `Not a fixture target: ${path}`); };
async function fixture() {
  const root = join(base, randomUUID()); safe(root); await mkdir(root);
  return { root, cleanup: async () => { safe(root); await rm(root, { recursive: true, force: true }); } };
}
const exists = async path => { try { await lstat(path); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
const digestA = 'a'.repeat(64), digestB = 'b'.repeat(64);
function record(id, parentSession, origin) { return { header: { id, version:4, createdAt:123, cwd:'F:\\fixture-project', ...(parentSession ? {parentSession} : {}), ...(origin ? {origin} : {}) } }; }

async function engineFixture() {
  const f = await fixture();
  const root = join(f.root, 'logs'); await mkdir(root);
  const spill = join(f.root, 'spills'); await mkdir(spill);
  const project = join(f.root, 'project'); await mkdir(project); await writeFile(join(project, 'keep.js'), 'PROJECT MUST SURVIVE');
  const records = [record('main'),record('child','main','subagent'),record('grand','child','subagent'),record('fork','main'),record('other')];
  const paths = new Map();
  const events = new Map();
  for (const item of records) {
    const dir = join(root, 'workspace', item.header.id); await mkdir(dir,{recursive:true});
    paths.set(item.header.id,dir);
    events.set(item.header.id,[{ data:{ attachmentId:`sha256:${item.header.id === 'other' || item.header.id === 'fork' ? digestA : digestB}` } }]);
    await writeFile(join(dir,'v4.jsonl'),JSON.stringify(item.header)+'\n'+JSON.stringify(events.get(item.header.id)));
    await writeFile(join(dir,'old-generation.backup'),'OLD SESSION DATA');
    await mkdir(join(spill,spillDirectoryName(item.header.id)));
    await writeFile(join(spill,spillDirectoryName(item.header.id),'result.txt'),'SESSION TEMP OUTPUT');
  }
  const calls = []; const removed = new Set();
  const adapter = {
    sessionRoot:root, async preflight(){calls.push('preflight');}, async checkFamily(){},
    running:new Set(), async checkInactive(ids){calls.push('inactive');const id=ids.find(id=>this.running.has(id));if(id)throw new DeletionError('SESSION_RUNNING','Fixture session is running.',{sessionId:id});},
    async records(){return records.filter(item=>!removed.has(item.header.id));}, async sessionPath(id){return paths.get(id);},
    fileIdentity:path=>nativePathIdentity(path,{ffi:koffi}),
    checkClosable(){}, async title(header){return header.id;}, isLive(){return false;},
    block(){calls.push('block');return()=>calls.push('unblock');}, captureState(){return[];},
    async stopAndClose(){calls.push('close');}, async restoreState(){calls.push('restore');},
    async acquireLease(id){calls.push(`lease:${id}`); return{release:async()=>calls.push(`release:${id}`)};},
    async read(id){return events.get(id);}, pendingAttachmentDigests(){return new Set();}, protectedAttachmentDigests(){return new Set();},
    attachmentCollectionSafe(){return false;},
    async supplementalPaths(ids){return ids.map(id=>({root:spill,path:join(spill,spillDirectoryName(id)),depth:1,sessionId:id}));},
    async prepareIndexErase(){calls.push('index-prepare');},
    async lockTargets(targets){
      const locks = await lockOwnedTrees(targets,{ffi:koffi});
      return { release:locks.release, remove:async target=>{calls.push(`remove:${target.path}`); if(adapter.fail && target.path===paths.get(adapter.fail)) throw new Error('fixture busy child'); return locks.remove(target);} };
    },
    markDeleted(id){removed.add(id);}, async removeAttachments(){return{files:0,bytes:0,kept:0};},
    async purgeSessionData(id){calls.push(`cache:${id}`);}, async finishIndexErase(ids){calls.push(`index:${ids.join(',')}`);},
    async removeReferences(ids){calls.push(`references:${ids.join(',')}`);},
    async verifyDeleted(id){assert.equal(await exists(paths.get(id)),false);}, notifyDeleted(){calls.push('notify');}, warn(message){calls.push(`warn:${message}`);},
  };
  return {...f,adapter,engine:new SessionDeletionEngine(adapter),paths,spill,project,calls};
}

// All host objects below are in-memory fixtures; no DSH profile/service is loaded.
function hostFixture() {
  const calls=[], live=new Map(), entries=new Map(), stored=new Map(), pending=new Map(), writers=new Map(), openHandles=new Set(), activities=new Map();
  const sessions={
    get:id=>entries.get(id)?.session, list:()=>[...entries.values()].map(entry=>entry.session),
    enter(session){const entry={id:session.id,session,announcement:'complete',appending:false,detachRequested:false};entries.set(session.id,entry);return()=>this.detachEntered(entry);},
    liveEntryFor(session){const entry=entries.get(session?.id);assert(entry?.session===session,'exact Session required');return entry;},
    detachEntered(entry){assert.equal(entries.get(entry.id),entry);entries.delete(entry.id);calls.push(`detach:${entry.id}`);},
  };
  const agents={get:id=>live.get(id),list:()=>[...live.values()],enter(agent){live.set(agent.id,agent);return()=>live.delete(agent.id);}};
  const persistence={
    root:base, tracker:{writers,openHandles,hasPending:id=>pending.has(id),pendingOf:id=>pending.get(id)},coldLogMemo:new Map(),migrationPreparations:new Map(),
    async list(){return[...new Map([...stored,...[...pending].map(([id,value])=>[id,{header:value.header}])]).values()];},
    async stat(id){return stored.get(id)??(pending.has(id)?{header:pending.get(id).header}:undefined);},
    async findLog(){return undefined;},async open(){throw new Error('fixture read should not open storage');},async create(){},memoizeStoredLog(){},
  };
  const jobs={rows:[],list:id=>jobs.rows.filter(job=>job.owner===undefined||job.owner===id),start(spec){calls.push(`job:${spec.owner}`);return'fixture-job';}};
  const manager={resident:new Map(),materializations:new Set(),assertAdmitting(agent){calls.push(`admit:${agent.id}`);},settlementState(){return'ready';},wake(activation){calls.push(`poke:${activation.childId}`);activation.poke?.resolve();}};
  const subagents={manager,async startActivation(){calls.push('activation');},async drainDescendants(){throw new Error('fixture forbids broad runtime ancestry teardown');},async drainChildren(parent,ids){calls.push(`drain-children:${parent.id}:${ids.join(',')}`);for(const id of ids)await adapter.handles.get(id)?.();}};
  const root={
    async waterfall(name,{sessionId},next){assert.equal(name,'workspace/session-activity');calls.push(`activity:${sessionId}`);return activities.get(sessionId)??next();},
    parallel(){throw new Error('fixture forbids stopping running work');},emit(){},
  };
  const workspaces={archivedSessionIds:[],pinnedSessionIds:[],list:()=>[],async archiveSession(id,options){assert.equal(options,undefined,'never request stopActivity');calls.push(`archive:${id}`);}};
  const loop={async resume(owner,options){calls.push(`resume:${options.resumeSessionId}`);return owner.handle;},async createAgent(owner,options){calls.push(`create:${options.sessionId}`);return owner.handle;}};
  const services={jobs}; const ctx={root,get:name=>services[name],on(){return()=>{};}};
  const adapter=Object.assign(Object.create(RuntimeAdapter.prototype),{
    ctx,root,persistence,agents,sessions,workspaces,loop,subagents,blocked:new Set(),deleted:new Set(),handles:new Map(),uploading:new Map(),pending:new Map(),closedEmpty:new Map(),starting:new Map(),restorers:[],lastRecords:[],
    query:{_observations:{cache:new Map(),store(){},read(){}}},cache:{async put(){}},domains:{async open(){}},spills:{async saveText(){}},schedule:{async serialize(operation){return operation();}},
    fenceDomain(){},async sessionPath(){return null;},warn(message){calls.push(`warn:${message}`);},
  });
  function session(id,events=[]) {
    const value={id,header:record(id).header,seq:events.length,snapshotEvents:()=>events};sessions.enter(value);return value;
  }
  function agent(id) {
    const value={id,session:session(id),phase:{kind:'idle'},status:'idle',
      send(message,_target,wake){calls.push(`send:${id}`);if(wake)this.wakeDriver();},followup(message){this.send(message,'next-turn',true);},steer(message){this.send(message,'next-step',true);},inject(message){this.send(message,'next-step',false);},
      wakeDriver(){calls.push(`wake:${id}`);this.phase={kind:'running'};this.status='running';},runMaintenance(job){calls.push(`maintenance:${id}`);return job();},
    };
    live.set(id,value);adapter.handles.set(id,async()=>{live.delete(id);entries.delete(id);calls.push(`dispose:${id}`);});return value;
  }
  function writer(id,header=record(id).header) {
    const handle={id,header,access:'write',async close(){openHandles.delete(handle);writers.delete(id);pending.delete(id);calls.push(`close:${id}`);}};
    writers.set(id,handle);openHandles.add(handle);pending.set(id,{header});return handle;
  }
  return{adapter,calls,live,entries,stored,pending,writers,openHandles,activities,jobs,manager,session,agent,writer,loop};
}

test('owned cascade excludes independent forks and their descendants',()=>{
  const rows=[record('main'),record('child','main','subagent'),record('grand','child','subagent'),record('fork','main'),record('fork-child','fork','subagent')];
  assert.deepEqual(deletionFamily(rows,'main').map(row=>row.header.id),['main','child','grand']);
});
test('attachment references are exact, cycle-safe, never arbitrary paths',()=>{
  const graph={ attachmentId:`sha256:${digestA}`, ignored:'C:\\fixture\\ignored-path', bad:{attachmentId:'SHA256:'+digestB} }; graph.self=graph;
  assert.deepEqual([...attachmentDigests(graph)],[digestA]);
});
test('strict wire rejects confirmation bypass and unexpected fields',()=>{
  const {descriptors}=makeRemoteContribution();
  const prepare=descriptors.find(d=>d.method==='prepare').parameters[0].codec.create();
  const remove=descriptors.find(d=>d.method==='delete').parameters[0].codec.create();
  assert.deepEqual(prepare.parse({sessionId:'main'}),{sessionId:'main'});
  assert.throws(()=>prepare.parse({sessionId:'main',confirmed:true}));
  assert.throws(()=>remove.parse({sessionId:'main',token:'x',confirmed:true}));
  assert.throws(()=>remove.parse({sessionId:'main'}));
  assert.throws(()=>prepare.parse({sessionId:'\0'}));
  assert.throws(()=>descriptors[0].result.create().parse({data:Infinity}));
});
test('no deletion without human decision or for calling session',async()=>{
  const f=await engineFixture(); try{
    const plan=await f.engine.preview('main');
    await assert.rejects(f.engine.delete(plan,true),{code:'CONFIRMATION_REQUIRED'});
    await assert.rejects(f.engine.delete(plan,()=>false),{code:'CONFIRMATION_REQUIRED'});
    await assert.rejects(f.engine.delete(plan,()=>true,{callerSessionId:'child'}),{code:'CALLER_SESSION'});
    assert.equal(await exists(f.paths.get('main')),true); assert(!f.calls.includes('close'));
  }finally{await f.cleanup();}
});
test('unload while confirmation waits never enters deletion',async()=>{
  const f=await engineFixture(); try{
    const plan=await f.engine.preview('main'); const decision=Promise.withResolvers();
    const pending=f.engine.delete(plan,()=>decision.promise); const rejected=assert.rejects(pending,{code:'UNLOADING'});
    await f.engine.dispose(); decision.resolve(true); await rejected;
    assert(!f.calls.includes('close')); assert.equal(await exists(f.paths.get('main')),true);
  }finally{await f.cleanup();}
});
test('actual native removal keeps project, independent fork and unrelated logs',async()=>{
  const f=await engineFixture(); try{
    const result=await f.engine.delete(await f.engine.preview('main'),()=>true);
    assert.equal(result.status,'deleted'); assert.deepEqual(result.deletedSessionIds,['grand','child','main']);
    assert.equal(await readFile(join(f.project,'keep.js'),'utf8'),'PROJECT MUST SURVIVE');
    assert.equal(await exists(f.paths.get('fork')),true); assert.equal(await exists(f.paths.get('other')),true);
    for(const id of ['main','child','grand']) assert.equal(await exists(join(f.spill,spillDirectoryName(id))),false);
    assert.equal(await exists(join(f.spill,spillDirectoryName('fork'))),true);
    assert(result.keptUnverifiedAttachments>0); assert(f.calls.indexOf('close')<f.calls.findIndex(x=>x.startsWith('remove:')));
  }finally{await f.cleanup();}
});
test('failed descendant preserves ancestors and cleans successful sibling collateral',async()=>{
  const f=await engineFixture(); try{
    f.adapter.fail='child'; const result=await f.engine.delete(await f.engine.preview('main'),()=>true);
    assert.equal(result.status,'partial'); assert.deepEqual(result.deletedSessionIds,['grand']);
    assert.equal(await exists(f.paths.get('main')),true); assert.equal(await exists(f.paths.get('child')),true);
    assert.equal(await exists(join(f.spill,spillDirectoryName('grand'))),false);
    assert.equal(await exists(join(f.spill,spillDirectoryName('child'))),true);
    assert(result.errors.some(e=>e.sessionId==='main'));
  }finally{await f.cleanup();}
});
test('changed lifecycle fails before stopping or removing records',async()=>{
  const f=await engineFixture(); try{
    const plan=await f.engine.preview('main'); plan.identities[0].lifecycle='changed';
    await assert.rejects(f.engine.delete(plan,()=>true),{code:'PLAN_CHANGED'});
    assert(!f.calls.includes('close')); assert.equal(await exists(f.paths.get('main')),true);
  }finally{await f.cleanup();}
});
test('changed owned-child parent requires fresh confirmation even when the family ids are unchanged',async()=>{
  const f=await engineFixture();try{
    const plan=await f.engine.preview('main');
    (await f.adapter.records()).find(row=>row.header.id==='grand').header.parentSession='main';
    await assert.rejects(f.engine.delete(plan,()=>true),{code:'PLAN_CHANGED'});
    assert(!f.calls.includes('close'));assert.equal(await exists(f.paths.get('grand')),true);
  }finally{await f.cleanup();}
});
test('shared attachment preservation does not read unrelated session transcripts',async()=>{
  const f=await engineFixture();try{
    const reads=[],prior=f.adapter.read;
    f.adapter.read=async id=>{reads.push(id);return prior(id);};
    f.adapter.removeAttachments=async digests=>{assert.equal(digests.size,0);return{files:0,bytes:0,kept:0};};
    const result=await f.engine.delete(await f.engine.preview('main'),()=>true);
    assert.equal(result.status,'deleted');assert.deepEqual(reads,['main','child','grand']);
    assert(result.keptUnverifiedAttachments>0);assert.equal(await exists(f.paths.get('fork')),true);
  }finally{await f.cleanup();}
});
test('preview rejects a running target or owned descendant without stopping anything',async()=>{
  const f=await engineFixture();try{
    for(const id of ['main','child','grand']){
      f.adapter.running.add(id);await assert.rejects(f.engine.preview('main'),{code:'SESSION_RUNNING'});f.adapter.running.clear();
    }
    assert(!f.calls.includes('close'));assert(!f.calls.some(call=>call.startsWith('remove:')));
    for(const id of ['main','child','grand'])assert.equal(await exists(f.paths.get(id)),true);
  }finally{await f.cleanup();}
});
test('a running independent fork neither blocks deletion nor joins its cascade',async()=>{
  const f=await engineFixture();try{
    f.adapter.running.add('fork');const result=await f.engine.delete(await f.engine.preview('main'),()=>true);
    assert.equal(result.status,'deleted');assert.equal(await exists(f.paths.get('fork')),true);
    assert(!result.deletedSessionIds.includes('fork'));
  }finally{await f.cleanup();}
});
test('preview rechecks work that starts while it reads the title',async()=>{
  const f=await engineFixture();try{
    f.adapter.title=async header=>{f.adapter.running.add('grand');return header.id;};
    await assert.rejects(f.engine.preview('main'),{code:'SESSION_RUNNING'});assert(!f.calls.includes('close'));
  }finally{await f.cleanup();}
});
test('confirmation cannot delete a family that started after preview',async()=>{
  const f=await engineFixture();try{
    const plan=await f.engine.preview('main');f.adapter.running.add('child');
    await assert.rejects(f.engine.delete(plan,()=>true),{code:'SESSION_RUNNING'});
    assert(!f.calls.includes('close'));assert(!f.calls.includes('index-prepare'));assert(!f.calls.includes('block'));
    assert.equal(await exists(f.paths.get('main')),true);
  }finally{await f.cleanup();}
});
test('execution checks again after closing admission, before any lifecycle side effect',async()=>{
  const f=await engineFixture();try{
    const plan=await f.engine.preview('main');const prior=f.adapter.supplementalPaths;
    f.adapter.supplementalPaths=async ids=>{f.adapter.running.add('grand');return prior(ids);};
    await assert.rejects(f.engine.delete(plan,()=>true),{code:'SESSION_RUNNING'});
    assert(f.calls.includes('block'));assert(f.calls.includes('unblock'));assert(!f.calls.includes('close'));assert(!f.calls.includes('restore'));
    assert(!f.calls.some(call=>call.startsWith('remove:')));
  }finally{await f.cleanup();}
});
test('an idle child admitted after the first execution snapshot requires a new confirmation',async()=>{
  const f=await engineFixture();try{
    const plan=await f.engine.preview('main'),prior=f.adapter.records;let reads=0;
    f.adapter.records=async()=>{const rows=await prior();return ++reads===2?[...rows,record('new-empty','main','subagent')]:rows;};
    await assert.rejects(f.engine.delete(plan,()=>true),{code:'PLAN_CHANGED'});
    assert(f.calls.includes('block'));assert(f.calls.includes('unblock'));assert(!f.calls.includes('close'));
    assert(!f.calls.some(call=>call.startsWith('remove:')));
  }finally{await f.cleanup();}
});
test('last execution check precedes native removal even after leases are acquired',async()=>{
  const f=await engineFixture();try{
    const plan=await f.engine.preview('main');const prior=f.adapter.acquireLease;
    f.adapter.acquireLease=async(id,path)=>{const lease=await prior(id,path);f.adapter.running.add('main');return lease;};
    await assert.rejects(f.engine.delete(plan,()=>true),{code:'SESSION_RUNNING'});
    assert(!f.calls.some(call=>call.startsWith('remove:')));assert.equal(await exists(f.paths.get('main')),true);
    assert(f.calls.includes('release:main'));assert(f.calls.includes('unblock'));
  }finally{await f.cleanup();}
});
test('confirmed directory identity is retained for idle loaded or unloaded sessions',async()=>{
  const f=await engineFixture();try{
    const plan=await f.engine.preview('main'),path=f.paths.get('main'),swapped=join(f.root,'original-main');safe(path);safe(swapped);
    await rename(path,swapped);await mkdir(path);await writeFile(join(path,'v4.jsonl'),'REPLACEMENT MUST SURVIVE');
    await assert.rejects(f.engine.delete(plan,()=>true),{code:'PATH_CHANGED'});
    assert.equal(await readFile(join(path,'v4.jsonl'),'utf8'),'REPLACEMENT MUST SURVIVE');assert.equal(await exists(swapped),true);
    assert(!f.calls.some(call=>call.startsWith('remove:')));
  }finally{await f.cleanup();}
});

test('scanner refuses roots, escape paths and directory junctions',async()=>{
  const f=await fixture(); try{
    const root=join(f.root,'root'), outside=join(f.root,'outside'); await mkdir(root); await mkdir(outside); await writeFile(join(outside,'keep.txt'),'KEEP');
    await assert.rejects(inspectOwnedPath(root,root),{code:'UNSAFE_PATH'});
    await assert.rejects(inspectOwnedPath(root,outside),{code:'UNSAFE_PATH'});
    await symlink(outside,join(root,'link'),'junction');
    await assert.rejects(inspectOwnedPath(root,join(root,'link')),{code:'UNSAFE_SYMLINK'});
    await assert.rejects(lockOwnedTrees([{root,path:join(root,'link')}],{ffi:koffi}),{code:'UNSAFE_SYMLINK'});
    assert.equal(await readFile(join(outside,'keep.txt'),'utf8'),'KEEP');
  }finally{await f.cleanup();}
});
test('held native ancestors prevent deterministic parent-directory swap',async()=>{
  const f=await fixture(); let locks; try{
    const root=join(f.root,'root'), parent=join(root,'project'), target=join(parent,'session'); await mkdir(target,{recursive:true}); await writeFile(join(target,'data.jsonl'),'SECRET');
    const checked=await inspectOwnedPath(root,target,{depth:2}); checked.nativeIdentity=await nativePathIdentity(target,{ffi:koffi});
    locks=await lockOwnedTrees([checked],{ffi:koffi});
    const swapped=join(root,'swapped'); safe(parent); safe(swapped);
    await assert.rejects(rename(parent,swapped),error=>['EPERM','EACCES','EBUSY'].includes(error.code));
    await locks.remove(checked); assert.equal(await exists(target),false); assert.equal(await exists(parent),true);
  }finally{await locks?.release();await f.cleanup();}
});
test('workspace ancestors are protected, not just the exact workspace path',()=>{
  const workspace=join(base,'project','nested');
  assert.throws(()=>RuntimeAdapter.prototype.protectWorkspace.call({protectedPaths:[workspace]},join(base,'project')),{code:'WORKSPACE_PROTECTED'});
});
test('method guards preserve receiver and do not overwrite later wrappers',()=>{
  const object={base:4,method(value){return this.base+value;}};
  const restore=wrapMethod(object,'method',function(method,args){return method.apply(this,args)*2;});
  assert.equal(object.method(3),14); const replacement=()=>99; object.method=replacement; restore(); assert.equal(object.method,replacement);
});
test('only exact owner lifecycle is selected; never raw agent fiber',async()=>{
  const effect=Symbol.for('cordis.effect'); let called=0;
  const owner=()=>{called++;}; owner[effect]={label:'agentLoop.lifecycle(main)'};
  const scope=()=>{throw new Error('wrong direct entry');}; scope[effect]={label:'agentLoop.scope(main)'};
  const root={fiber:{_disposables:[]},registry:{*values(){yield{fibers:[{_disposables:[owner]}]};}}};
  const loop={runtime:{ctx:{fiber:{_disposables:[scope]}}}};
  await findLifecycleDisposer(root,loop,'main')(); assert.equal(called,1);
  assert.throws(()=>findLifecycleDisposer(root,loop,'unknown'),{code:'UNSUPPORTED_LIFECYCLE'});
});
test('host admits loaded idle Agents, bare Sessions and parked local activations',async()=>{
  const f=hostFixture(),main=f.agent('main');f.session('bare');f.manager.resident.set('parked',{kind:'local',parent:main});
  assert.equal(f.adapter.isLive('main'),true);assert.equal(f.adapter.isLive('bare'),true);
  await f.adapter.checkInactive(['main','bare']);f.adapter.checkClosable('main');f.adapter.checkClosable('bare');
  assert(!f.calls.some(call=>call.startsWith('dispose:')));
});
test('host refuses turn, maintenance, job and external/materializing child work, not presence',async()=>{
  const f=hostFixture(),main=f.agent('main');main.status='running';
  await assert.rejects(f.adapter.checkInactive(['main']),{code:'SESSION_RUNNING'});main.status='idle';main.phase={kind:'maintenance'};
  await assert.rejects(f.adapter.checkInactive(['main']),{code:'SESSION_RUNNING'});main.phase={kind:'idle'};
  for(const status of ['running','stopping']){f.jobs.rows=[{owner:'main',status}];await assert.rejects(f.adapter.checkInactive(['main']),{code:'SESSION_RUNNING'});}
  f.jobs.rows=[{owner:'main',status:'failed'},{owner:undefined,status:'running'},{owner:'fork',status:'running'}];await f.adapter.checkInactive(['main']);
  f.manager.resident.set('external',{kind:'external',parent:main});await assert.rejects(f.adapter.checkInactive(['main']),{code:'SESSION_RUNNING'});f.manager.resident.clear();
  f.manager.materializations.add({lineage:[main]});await assert.rejects(f.adapter.checkInactive(['main']),{code:'SESSION_RUNNING'});f.manager.materializations.clear();
  f.activities.set('main',[{kind:'subagent',items:[{id:'child'}]}]);await assert.rejects(f.adapter.checkInactive(['main']),{code:'SESSION_RUNNING'});
});
test('host repeats synchronous work checks after an asynchronous activity query',async()=>{
  const f=hostFixture(),main=f.agent('main'),prior=f.adapter.root.waterfall;
  f.adapter.root.waterfall=async(...args)=>{const result=await prior(...args);main.status='running';return result;};
  await assert.rejects(f.adapter.checkInactive(['main']),{code:'SESSION_RUNNING'});
});
test('stable pending writers are idle, while construction claims and mismatched handles refuse',async()=>{
  const f=hostFixture();f.writer('blank');await f.adapter.checkInactive(['blank']);f.adapter.checkClosable('blank');
  f.writers.set('starting',null);await assert.rejects(f.adapter.checkInactive(['starting']),{code:'SESSION_STARTING'});assert.throws(()=>f.adapter.checkClosable('starting'),{code:'SESSION_STARTING'});
  f.pending.set('unknown',{header:record('unknown').header});assert.throws(()=>f.adapter.checkClosable('unknown'),{code:'UNSUPPORTED_LIFECYCLE'});
  f.pending.set('blank',{header:{...f.pending.get('blank').header}});assert.throws(()=>f.adapter.checkClosable('blank'),{code:'UNSUPPORTED_LIFECYCLE'});
});
test('unloaded and archived idle sessions close borrowed handles without stopping work',async()=>{
  const f=hostFixture();f.stored.set('main',record('main'));f.adapter.workspaces.archivedSessionIds.push('main');
  const owned={id:'main',async close(){f.openHandles.delete(owned);f.calls.push('borrowed-close');}},fork={id:'fork',async close(){throw new Error('independent reader must survive');}};
  f.openHandles.add(owned);f.openHandles.add(fork);await f.adapter.checkInactive(['main']);f.adapter.checkClosable('main');await f.adapter.stopAndClose(['main']);
  assert(f.calls.includes('archive:main'));assert(f.calls.includes('borrowed-close'));assert(f.openHandles.has(fork));assert(!f.calls.some(call=>call.startsWith('drain:')));
});
test('unmaterialized unloaded and bare loaded Sessions keep their identities through idle teardown',async()=>{
  const f=hostFixture(),bare=f.session('bare',[{data:{attachmentId:`sha256:${digestA}`}}]);f.writer('bare',bare.header);const blank=f.writer('blank');
  f.adapter.checkClosable('bare');f.adapter.checkClosable('blank');await f.adapter.stopAndClose(['bare','blank']);
  assert.equal(f.entries.has('bare'),false);assert.equal(f.writers.size,0);assert.equal(f.pending.size,0);assert.equal(f.openHandles.size,0);
  assert.equal(f.adapter.closedEmpty.get('bare'),bare.header);assert.equal(f.adapter.closedEmpty.get('blank'),blank.header);
  assert.deepEqual((await f.adapter.records()).map(row=>row.header.id),['bare','blank']);assert.deepEqual(await f.adapter.read('blank'),[]);
  assert(f.adapter.pendingAttachmentDigests('bare').has(digestA));
});
test('idle closure cannot cancel a running archived target or a running owned child',async()=>{
  const f=hostFixture(),main=f.agent('main'),child=f.agent('child');f.adapter.workspaces.archivedSessionIds.push('main');child.status='running';
  await assert.rejects(f.adapter.stopAndClose(['main','child']),{code:'SESSION_RUNNING'});main.status='running';child.status='idle';
  await assert.rejects(f.adapter.stopAndClose(['main','child']),{code:'SESSION_RUNNING'});
  assert(!f.calls.some(call=>/^(archive|dispose|close|drain):/.test(call)));
});
test('independent fork work is never followed through manager ancestry or drained with its source',async()=>{
  const f=hostFixture(),main=f.agent('main'),child=f.agent('child'),fork=f.agent('fork'),forkChild=f.agent('fork-child');
  child.session.header.parentSession='main';child.session.header.origin='subagent';fork.session.header.parentSession='main';forkChild.session.header.parentSession='fork';forkChild.session.header.origin='subagent';
  fork.status='running';forkChild.status='running';f.manager.materializations.add({lineage:[forkChild,fork,main]});
  f.adapter.lastRecords=[main,child,fork,forkChild].map(agent=>({header:agent.session.header}));
  f.manager.resident.set('fork-external',{kind:'external',parent:fork});
  await f.adapter.checkInactive(['main','child']);const restore=f.adapter.block(['main','child']);
  try{await f.adapter.stopAndClose(['main','child']);}finally{restore();}
  assert.equal(f.live.has('main'),false);assert.equal(f.live.has('child'),false);assert.equal(f.live.get('fork'),fork);assert.equal(f.live.get('fork-child'),forkChild);
  assert(f.calls.includes('drain-children:main:child'));assert(!f.calls.includes('dispose:fork'));assert(!f.calls.includes('dispose:fork-child'));
});
test('a session without owned children never requires a subagent teardown seam',async()=>{
  // 0.2.2-rc.5 keeps drainDescendants only. With no owned child there is nothing
  // to drain, so the seam must not block deleting an otherwise idle session.
  const f=hostFixture(),main=f.agent('main');
  f.adapter.subagents={async drainDescendants(){throw new Error('must not drain without owned children');}};
  f.adapter.lastRecords=[main].map(agent=>({header:agent.session.header}));
  const restore=f.adapter.block(['main']);
  try{await f.adapter.stopAndClose(['main']);}finally{restore();}
  assert.equal(f.live.has('main'),false);assert(!f.calls.some(call=>call.startsWith('drain')));
});
test('owned children drain through the root-scoped teardown of a release without drainChildren',async()=>{
  const f=hostFixture(),main=f.agent('main'),child=f.agent('child');
  child.session.header.parentSession='main';child.session.header.origin='subagent';
  f.adapter.lastRecords=[main,child].map(agent=>({header:agent.session.header}));
  let drained;
  f.adapter.subagents={async drainDescendants(parents){drained=parents.map(parent=>parent.id);for(const id of ['child'])await f.adapter.handles.get(id)?.();}};
  const restore=f.adapter.block(['main','child']);
  try{await f.adapter.stopAndClose(['main','child']);}finally{restore();}
  assert.deepEqual(drained,['main']);assert.equal(f.live.has('child'),false);
});
test('owned children without any teardown seam fail closed and remove nothing',async()=>{
  const f=hostFixture(),main=f.agent('main'),child=f.agent('child');
  child.session.header.parentSession='main';child.session.header.origin='subagent';
  f.adapter.lastRecords=[main,child].map(agent=>({header:agent.session.header}));
  f.adapter.subagents={};
  await assert.rejects(f.adapter.stopAndClose(['main','child']),{code:'UNSUPPORTED_RUNTIME'});
  assert.equal(f.live.get('main'),main);assert.equal(f.live.get('child'),child);
  // Archive admission runs before the seam; the engine restores it on rollback.
  // No lifecycle teardown may happen once the seam is known to be missing.
  assert(!f.calls.some(call=>/^(dispose|close):/.test(call)));
});
test('bare publication admission requires the exact completed quiet Session entry',()=>{
  const f=hostFixture(),session=f.session('bare'),entry=f.entries.get('bare');
  for(const announcement of ['pending','dispatching','failed',undefined]){
    entry.announcement=announcement;
    assert.throws(()=>f.adapter.checkClosable('bare'),{code:'UNSUPPORTED_LIFECYCLE'});
  }
  entry.announcement='complete';entry.appending=true;
  assert.throws(()=>f.adapter.checkClosable('bare'),{code:'UNSUPPORTED_LIFECYCLE'});
  entry.appending=false;entry.detachRequested=true;
  assert.throws(()=>f.adapter.checkClosable('bare'),{code:'UNSUPPORTED_LIFECYCLE'});
  entry.detachRequested=false;f.adapter.checkClosable('bare');assert.equal(f.adapter.sessions.get('bare'),session);
});
test('transaction fences existing wake/input/maintenance and owner jobs but leaves independent work alone',()=>{
  const f=hostFixture(),main=f.agent('main'),fork=f.agent('fork'),prior=main.send,restore=f.adapter.block(['main']);
  try{
    for(const action of [()=>main.followup({}),()=>main.steer({}),()=>main.inject({}),()=>main.wakeDriver(),()=>main.runMaintenance(()=>{})])assert.throws(action,{code:'SESSION_DELETING'});
    assert.throws(()=>f.jobs.start({owner:'main'}),{code:'SESSION_DELETING'});assert.throws(()=>f.manager.assertAdmitting(main),{code:'SESSION_DELETING'});
    fork.followup({});f.jobs.start({owner:'fork'});f.manager.assertAdmitting(fork);assert.equal(main.status,'idle');assert.equal(fork.status,'running');
  }finally{restore();}
  assert.equal(main.send,prior);assert.equal(f.adapter.blocked.size,0);main.followup({});assert.equal(main.status,'running');assert.equal(f.adapter.restorers.length,0);
});
test('selected natural child settlement parks instead of retrying maintenance, and rollback wakes it',()=>{
  const f=hostFixture();f.agent('main');const activation={kind:'local',childId:'main',poke:Promise.withResolvers()};f.manager.resident.set('main',activation);
  const restore=f.adapter.block(['main']);assert.equal(f.manager.settlementState(activation,activation.poke),'wait');restore();
  assert(f.calls.includes('poke:main'));assert.equal(f.manager.settlementState(activation,activation.poke),'ready');
});
test('failed admission-fence installation rolls back all selected state',()=>{
  const f=hostFixture(),main=f.agent('main'),bad=f.agent('bad'),prior=main.send;Object.defineProperty(bad,'send',{configurable:false,value:bad.send});
  assert.throws(()=>f.adapter.block(['main','bad']),{code:'UNSUPPORTED_RUNTIME'});assert.equal(f.adapter.blocked.size,0);assert.equal(main.send,prior);
});
test('resumeSessionId and low-level publication are fenced before startup, including in-flight admission',async()=>{
  const f=hostFixture(),main=f.agent('main'),gate=Promise.withResolvers();f.loop.resume=async(owner,options)=>{f.calls.push(`resume:${options.resumeSessionId}`);await gate.promise;return owner.handle;};
  f.adapter.installGuards();const owner={handle:{agent:main,async dispose(){}}};
  try{
    f.adapter.blocked.add('main');await assert.rejects(f.loop.resume(owner,{resumeSessionId:'main'}),{code:'SESSION_DELETING'});
    assert(!f.calls.includes('resume:main'));assert.throws(()=>f.adapter.sessions.enter({id:'main',header:record('main').header}),{code:'SESSION_DELETING'});assert.throws(()=>f.adapter.agents.enter(main),{code:'SESSION_DELETING'});
    f.adapter.blocked.clear();const resumed=f.loop.resume(owner,{resumeSessionId:'main'});await assert.rejects(f.adapter.checkInactive(['main']),{code:'SESSION_STARTING'});
    gate.resolve();await resumed;await f.adapter.checkInactive(['main']);assert.equal(f.adapter.starting.size,0);
  }finally{gate.resolve();await f.adapter.dispose();}
});

test('inactive v2 reminder prompts and delivery history are removed only for the target session',async()=>{
  const f=await fixture(); try{
    const values=new Map([
      ['active',{target:{kind:'session',sessionId:'main'},record:{id:'active',prompt:'ACTIVE PRIVATE'},status:'active'}],
      ['inactive',{target:{kind:'session',sessionId:'main'},record:{id:'inactive',prompt:'CURRENT PRIVATE'},status:'paused',deliveryHistory:{records:[{prompt:'OLD PRIVATE'}]}}],
      ['fork',{target:{kind:'session',sessionId:'fork'},record:{id:'fork',prompt:'KEEP FORK'},status:'paused',involvedSessionIds:['main']}],
      ['independent',{target:{kind:'new',create:{}},record:{id:'independent',prompt:'KEEP HOST TASK'},status:'active',involvedSessionIds:['main']}],
    ]);
    for(const [key,value]of values)await writeFile(join(f.root,key+'.json'),JSON.stringify(value));
    const tasks={entries:()=>values.entries(),async deleteMany(keys){let removed=0;for(const key of keys){const path=join(f.root,key+'.json');safe(path);await rm(path);if(values.delete(key))removed++;}return removed;}};
    let chain=Promise.resolve();let changed=0;
    const schedule={serialize(operation){const result=chain.then(operation);chain=result.catch(()=>undefined);return result;},async getDomain(){return{table:name=>{assert.equal(name,'tasks');return tasks;}};},
      async removeRows(keys,_label,rearm){assert.equal(rearm,true);const removed=await tasks.deleteMany(keys);if(removed)changed++;return removed;}};
    assert.equal(await purgeOwnedScheduleRows(schedule,'main'),2);
    assert.equal(await exists(join(f.root,'active.json')),false);assert.equal(await exists(join(f.root,'inactive.json')),false);
    for(const key of ['fork','independent'])assert.equal(await readFile(join(f.root,key+'.json'),'utf8'),JSON.stringify(values.get(key)));
    assert.equal(changed,1);
  }finally{await f.cleanup();}
});
test('queued durable writes are rejected before memory reinsertion, not silently skipped',async()=>{
  const backing=new Map(),memory=new Map(),blocked=new Set(),deleted=new Set();
  const unit={async putRecord(table,key,value){backing.set(`${table}:${key}`,value);}};
  const release=Promise.withResolvers();
  const oldWrite=release.promise.then(async()=>{const value={sessionId:'main',record:{prompt:'OLD PRIVATE'}};await unit.putRecord('tasks','task',value);memory.set('task',value);});
  const restore=fenceOwnedRecordWrites(unit,'tasks',(_key,value)=>value.sessionId,blocked,deleted,id=>id!=='missing');
  blocked.add('main');const rejected=assert.rejects(oldWrite,{code:'SESSION_DELETING'});release.resolve();await rejected;
  assert.equal(backing.size,0);assert.equal(memory.size,0);
  await assert.rejects(unit.putRecord('tasks','bad',{sessionId:'missing'}),{code:'MISSING_SESSION'});
  await unit.putRecord('tasks','other',{sessionId:'other'});assert.equal(backing.has('tasks:other'),true);
  restore();
});

test('owning SQLite queue removes old FTS text, current rows and WAL without cursor regression',async()=>{
  const f=await fixture(); const path=join(f.root,'index.sqlite'); const db=new DatabaseSync(path); try{
    db.exec(`PRAGMA application_id=1146308689; PRAGMA user_version=8; PRAGMA journal_mode=WAL;
      CREATE TABLE search_state(singleton INTEGER PRIMARY KEY,global_generation INTEGER); INSERT INTO search_state VALUES(1,9);
      CREATE TABLE persisted_sessions(id TEXT PRIMARY KEY); CREATE TEMP TABLE live_sessions(id TEXT PRIMARY KEY);
      CREATE VIRTUAL TABLE persisted_docs USING fts5(text,session_id UNINDEXED);
      CREATE VIRTUAL TABLE temp.live_docs USING fts5(text,session_id UNINDEXED);`);
    const old='obsolete-private-'+randomUUID(), current='current-private-'+randomUUID();
    db.prepare('INSERT INTO persisted_docs(text,session_id) VALUES(?,?)').run(old,'main');
    db.prepare('DELETE FROM persisted_docs WHERE session_id=?').run('main');
    db.prepare('INSERT INTO persisted_docs(text,session_id) VALUES(?,?)').run(current,'main');
    db.exec("INSERT INTO persisted_sessions VALUES('main'),('fork'); INSERT INTO persisted_docs(text,session_id) VALUES('FORK RETAINED','fork'); INSERT INTO temp.live_sessions VALUES('main'); INSERT INTO temp.live_docs(text,session_id) VALUES('LIVE PRIVATE','main');");
    let tail=Promise.resolve(); const query={_globalGeneration:111,_localGeneration:9,
      _serialized(_signal,operation){const pending=tail.then(operation);tail=pending.catch(()=>{});return pending;}, async _ensureReady(){},_requireDb(){return db;},
      _mainGeneration(){return db.prepare('SELECT global_generation FROM search_state WHERE singleton=1').get().global_generation;},
      _deleteSession(source,id){const prefix=source==='live'?'temp.live':'persisted';db.prepare(`DELETE FROM ${prefix}_docs WHERE session_id=?`).run(id);db.prepare(`DELETE FROM ${prefix}_sessions WHERE id=?`).run(id);},
    };
    await prepareOwnedSearchErase(query); await finishOwnedSearchErase(query,['main']);
    assert.equal(query._globalGeneration,112);assert.equal(query._localGeneration,10);
    assert.equal(db.prepare("SELECT count(*) AS n FROM persisted_sessions WHERE id='fork'").get().n,1);
    for(const candidate of [path,path+'-wal']) if(await exists(candidate)){
      const data=await readFile(candidate);assert.equal(data.includes(Buffer.from(old)),false);assert.equal(data.includes(Buffer.from(current)),false);
    }
  }finally{db.close();await f.cleanup();}
});
