import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {localExecutionGrant} from '../bridges/execution-permissions.mjs';
import {createStudio} from '../bridges/studio/service.mjs';
import {evidence,ledger,sha} from '../bridges/studio/evidence.mjs';
import {resolveDispatch,PURPOSES} from '../bridges/dispatch/policy.mjs';
import {dispatchLayeredTask} from '../bridges/dispatch/runtime.mjs';
import {artwork,plan} from '../bridges/studio/plan.mjs';
import {DispatchPaths} from '../bridges/dispatch/path-store.mjs';
import {randomUUID} from 'node:crypto';

const claude={backend:'Antigravity Claude',model:'claude-opus-5-5-high',format:'svg'};
const gemini={backend:'Gemini',model:'gemini-4-neon-xhigh',format:'svg'};
const svg=(name,n)=>'<svg xmlns="http://www.w3.org/2000/svg"><title>'+name+n+'</title><circle r="10"/></svg>';
const actor={scope:randomUUID(),source:'subscription',session_id:randomUUID()};
function fixture(t,override){
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'dsh-studio-test-')));
  const cwd=path.join(root,'project');fs.mkdirSync(cwd);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const calls=[];
  const runtime={taskWorkspace:()=>({cwd,allowWrite:true,grant:localExecutionGrant({workspaceRoot:cwd,cwd,write:true})}),
    images:{async call(a,action,input){
      assert.equal(a,actor);assert.equal(action,'start');calls.push(input);
      const r={status:'completed',dispatched:true,task_id:randomUUID(),selected_model:input.model,model_evidence:'locked_session_only',
        attachments:input.imageAttachments?.length??0,answer:input.prompt.startsWith('Inspect')?'**PASS** good':svg(input.model,calls.length)};
      return override?override(input,r,calls.length):r;
    }}};
  const open=()=>createStudio(runtime,root,{paint:async({source})=>({bytes:Buffer.from('synthetic-'+source),checks:{ok:true,engine:'simulated'}})});
  const service=open();
  const spec={cwd,brief:'private TEST_BRIEF',authors:[claude,gemini],rounds:1,peerReview:true,maxCalls:6,
    idempotencyKey:'new-design',acceptImageAttachments:true,acceptAntigravityUsage:true};
  const call=(action,input)=>service.call(actor,action,input);
  return {open,root,cwd,service,spec,call,calls,runtime};
}
test('fresh, legacy and restarted roots require an explicit backend for every purpose',async t=>{
  const {root}=fixture(t);
  const cfg={pool_root:path.join(root,'pool'),context_dir:path.join(root,'contexts')};
  for(const purpose of PURPOSES){
    for(const extra of [{},{stopAt:'executor',dispatchVia:'sol',entryStructure:'astra'},{source:'api'}]){
      const p=resolveDispatch({purpose,...extra,prompt:'What does Gemini cost?'});
      assert.equal(p.host_execution,true);assert.equal(p.executor,null);assert.equal(p.coordinator,null);
    }
  }
  for(const p of [new DispatchPaths(cfg),new DispatchPaths(cfg)]){
    assert.equal(p.resolve(actor.scope).stopAt,'astra');
    assert.equal(p.resolve(actor.scope,{backend:'Gemini'}).dispatchVia,'entry');
    assert.equal(p.resolve(actor.scope).stopAt,'astra');
  }
  const explode=()=>{throw Error('implicit delegation');};
  const r=await dispatchLayeredTask({prompt:'Compare Gemini and Claude'}, {coordinator:{coordinate:explode},dsh:{submit:explode}});
  assert.equal(r.dispatched,false);
  assert.throws(()=>resolveDispatch({purpose:'image_generation',backend:'Antigravity Claude'}),{code:'NATIVE_BITMAP_UNAVAILABLE'});
});
test('evidence never promotes a claim, a text suggestion, a failed attachment or an unknown result',t=>{
  const {root}=fixture(t);
  const r={task_id:'one',backend:'antigravity-claude',status:'completed',answer:'I drew it and tested it on device',dispatched:true,attachments:0};
  for(const role of ['design','svg','bitmap','source','render','implementation','test','device','vision','code','document','research']){
    assert.notEqual(evidence(r,{role}).verification,'delivered');
  }
  for(const status of ['failed','unknown_after_disconnect','preparing'])assert.notEqual(evidence({...r,status,attachments:1},{role:'vision'}).verification,'delivered');
  assert.equal(evidence({...r,attachments:1},{role:'vision'}).verification,'delivered');
  assert.equal(evidence({...r,generated_image:{sha256:sha('x')}},{role:'bitmap'}).verification,'insufficient_evidence');
  const l=ledger(root);l.record('a',{role:'advice'},r);
  assert.ok(!JSON.stringify(l.list()).includes(r.answer));assert.equal(l.read('b','one'),null);
});
test('blind exchange, immutable drafts, private review, author revisions, replay after restart',async t=>{
  const {call,calls,spec,open,cwd}=fixture(t);
  const started=await call('start',spec);
  const taskId=started.task_id;
  const done=await call('wait',{taskId});
  assert.equal(done.status,'completed',JSON.stringify(done));
  assert.deepEqual(calls.map(c=>c.model),[claude,gemini,gemini,claude,claude,gemini].map(a=>a.model));
  assert.deepEqual(done.calls.filter(r=>r.role==='peer').map(c=>c.opinion),['PASS','PASS']);
  assert.equal(calls[0].prompt,calls[1].prompt);assert(!calls[1].imageAttachments);
  assert.match(calls[2].imageAttachments[0].relativePath,/author-1/);
  assert(!calls[2].prompt.includes(claude.model));
  assert.ok(calls[4].prompt.includes(svg(claude.model,1)));assert(!calls[4].prompt.includes(gemini.model));
  const file=path.join(cwd,done.folder,'author-1/v1.svg');
  assert.equal(fs.readFileSync(file,'utf8'),svg(claude.model,1));
  assert.ok(fs.existsSync(path.join(cwd,done.folder,'index.html')));
  assert.equal(JSON.stringify(await call('report',{taskId})).includes(spec.brief),false);
  assert.equal((await open().call(actor,'start',spec)).task_id,taskId);
  assert.equal(calls.length,6);
  await assert.rejects(open().call({...actor,session_id:randomUUID()},'get',{taskId}),{code:'STUDIO_TASK_NOT_FOUND'});
  await assert.rejects(call('start',{...spec,brief:'changed'}),{code:'STUDIO_KEY_CONFLICT'});
  fs.appendFileSync(file,'MODIFIED');
  assert.deepEqual((await call('verify',{taskId})).modified_or_missing,['author-1/v1.svg']);
});
test('text advice is retained but cannot be rendered or used as a missing blind draft',async t=>{
  const {call,calls,spec}=fixture(t,(i,r,n)=>n===2?{...r,answer:'My idea is a red circle.'}:r);
  const taskId=(await call('start',spec)).task_id;
  const r=await call('wait',{taskId});
  assert.equal(r.error,'STUDIO_SOURCE_MISSING');assert.equal(r.work[1].original.length,0);
  assert.equal(calls.length,2);assert.equal(r.work[0].original.length,1);
  assert.equal((await call('start',spec)).status,'failed');assert.equal(calls.length,2);
});
test('pause checkpoints, restart and same-owner resume never resend a completed turn',async t=>{
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const {call,calls,spec,open}=fixture(t,async(i,r,n)=>{if(n===1)await gate;return r;});
  const taskId=(await call('start',spec)).task_id;
  await call('pause',{taskId});release();
  assert.equal((await call('wait',{taskId})).status,'paused');
  const fresh=open();
  await assert.rejects(fresh.call(actor,'resume',{taskId,maxCalls:7}),{code:'STUDIO_INPUT_INVALID'});
  await assert.rejects(fresh.call(actor,'resume',{taskId,timeBudgetMs:9999999}),{code:'STUDIO_RESUME_TIME_INVALID'});
  await fresh.call(actor,'resume',{taskId,timeBudgetMs:1800000});
  const done=await fresh.call(actor,'wait',{taskId});
  assert.equal(done.status,'completed');assert.equal(calls.length,6);
  assert.equal(done.timeBudgetMs,1800000);assert.equal(done.maxCalls,6);assert.equal(done.time_changes[0].from,900000);
});
test('only an explicit failed child receipt permits one retry, preserving earlier work and budget history',async t=>{
  const {spec,calls,call,open}=fixture(t,(input,r,n)=>n===2?{...r,status:'failed',answer:null,error_code:'PROVIDER_TIMEOUT'}:r);
  const taskId=(await call('start',spec)).task_id;
  const partial=await call('wait',{taskId});
  assert.equal(partial.error,'PROVIDER_TIMEOUT');
  const svc=open();
  assert.equal(svc.snapshot()[0].status,'failed');
  await assert.rejects(svc.call(actor,'resume',{taskId}),{code:'STUDIO_SETTLED_NO_REPLAY'});
  await assert.rejects(svc.call(actor,'retry',{taskId}),{code:'STUDIO_RETRY_AUTHORIZATION_REQUIRED'});
  const auth={taskId,failedTaskId:partial.calls[1].task_id,additionalCalls:1,confirmRetry:true,acceptAntigravityUsage:true,timeoutMs:360000};
  await assert.rejects(svc.call(actor,'retry',{...auth,failedTaskId:partial.calls[0].task_id}),{code:'STUDIO_RETRY_UNCONFIRMED'});
  await svc.call(actor,'retry',auth);
  await svc.call(actor,'retry',auth);
  const completed=await svc.call(actor,'wait',{taskId});
  assert.equal(completed.status,'completed');
  assert.equal(completed.calls.length,7);
  assert.equal(completed.files[0].sha256,partial.files[0].sha256);
  assert.equal(calls[2].model,gemini.model);assert.notEqual(calls[1].idempotencyKey,calls[2].idempotencyKey);
  assert.equal((await open().call(actor,'retry',auth)).status,'completed');
  assert.equal(calls.length,7);
});

test('no extra calls on cancellation, no paths, tools or extra usage without grant',async t=>{
  const {call,calls,spec,runtime}=fixture(t);
  assert.throws(()=>plan({...spec,authors:[{...claude,format:'bitmap'}],peerReview:false}),{code:'NATIVE_BITMAP_UNAVAILABLE'});
  assert.throws(()=>plan({...spec,referenceImages:['../a.png']}));
  assert.throws(()=>plan({...spec,acceptImageAttachments:false}));assert.throws(()=>plan({...spec,maxCalls:5}));
  assert.throws(()=>plan({...spec,textureTool:{backend:'Gemini',model:gemini.model}}));
  assert.throws(()=>artwork('<svg><script>test</script></svg>','svg'));
  assert.throws(()=>plan({...spec,writes:['C:/other']}));assert.throws(()=>plan({...spec,authors:[{...claude,backend:'Claude'}]}));
  const taskId=(await call('start',spec)).task_id;
  assert.equal((await call('cancel',{taskId})).status,'cancelled');
  assert.ok(calls.length<=1);
  runtime.taskWorkspace=()=>({allowWrite:false});
  await assert.rejects(call('start',{...spec,idempotencyKey:'denied'}),{code:'STUDIO_OUTPUT_DENIED'});
});
