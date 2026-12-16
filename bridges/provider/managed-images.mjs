import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { providerError, SAFE_PROVIDER_KEY } from './config.mjs';
import { googleProxy } from './antigravity-network.mjs';
import { readImageAttachments } from './image-attachments.mjs';
import { createIsolatedImageHost,studioSource } from './isolated-image-host.mjs';
import { isAntigravityGeneration, validateImageRequest } from './image-admission.mjs';
import { collectGeneratedImage, ensureNewOutput, outputPlan, stageReferences } from './image-generation.mjs';
import { normalizeBackend } from '../dispatch/policy.mjs';
import { pathFields, authorizeDispatchCaller, assertAgentAllowed } from '../dispatch/path.mjs';
import { GEMINI_CATALOG } from '../model-settings.mjs';
import { redact } from '../dsh/core.mjs';
import { validateWaitMs } from '../task-lifecycle.mjs';
import { providerSessionKey } from '../runtime/session-retention.mjs';

const deny = (code, message) => {throw providerError(code,message);};
const unavailable = () => deny('PROVIDER_IMAGE_PROFILE_UNVERIFIED','The signed image transport is not ready. No fallback or retry.');
const invalid = () => deny('PROVIDER_IMAGE_INPUT_INVALID','Use a new bounded read-only review in the current project.');
const claudes = ['sonnet','opus'].flatMap(m=>['low','medium','high'].map(level=>'claude-'+m+'-5-5-'+level));
const validKey = k => typeof k==='string' && SAFE_PROVIDER_KEY.test(k) && redact(k)===k;
const present = (root,leaf) => {
  const p=path.join(root,leaf);
  if(!fs.existsSync(p) || fs.lstatSync(p).isSymbolicLink() || path.relative(p,fs.realpathSync.native(p))) unavailable();
  return p;
};
function verified(root,name,hash) {
  const file=present(root,name);
  if(!/^[a-f0-9]{64}$/.test(hash) || createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==hash) unavailable();
  return file;
}
export function createNativeVision(config) {
  const bin=fileURLToPath(new URL('./windows',import.meta.url));
  if(process.platform!=='win32' || !config.central || !fs.existsSync(path.join(bin,'vision-binaries.json')))return null;
  const pin=JSON.parse(fs.readFileSync(present(bin,'vision-binaries.json'),'utf8').replace(/^\uFEFF/,''));
  const base=present(path.join(os.homedir(),'.ai-rule-framework-recovery'),'vision-login-47831');
  const readerPath=verified(bin,'DSH.ImageAttachmentReader.exe',pin.reader);
  const executable=verified(bin,'VisionWorker.exe',pin.worker);
  const work=path.join(base,'vision-job-v1');
  const stateDirectory=path.join(base,'review-receipts-v1');
  const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,USERPROFILE:os.homedir(),PATH:path.join(process.env.SystemRoot,'System32')};
  function recover() {
    if(!fs.existsSync(work))return;
    verified(bin,'VisionWorker.exe',pin.worker);
    const result=spawnSync(executable,['recover'],{cwd:bin,env,timeout:12000,windowsHide:true,stdio:'ignore'});
    if(result.status!==0 || fs.existsSync(work))deny('PROVIDER_IMAGE_CLEANUP_REQUIRED','The previous isolated profile has not closed. Do not retry this task.');
  }
  recover();
  return {readerPath,stateDirectory,emptyWorkspace:bin,afterExit:recover,answerImages:true,generation:true,
    launch(grant){
      recover();
      verified(bin,'VisionWorker.exe',pin.worker);verified(bin,'DSH.ImageAttachmentReader.exe',pin.reader);
      const configured=googleProxy(config.pool.providers[grant.backend]);
      const sessionWorkspace=path.join(base,'data','workspace');
      const mode=grant.output ? {args:['generate'],
        stageImages:(images,signal)=>stageReferences(sessionWorkspace,images,readerPath,signal),
        collectImage:(sessionId,signal)=>collectGeneratedImage({brain:path.join(base,'data','.gemini','antigravity-cli','brain'),
          sessionId,format:grant.output.format,readerPath,signal})} : {args:[]};
      const worker={executable,...mode,env,sessionWorkspace,requireNativeWorker:true};
      if(configured===undefined)return worker;
      const proxy=new URL(configured);
      if(proxy.protocol!=='http:'||proxy.hostname!=='127.0.0.1'||!proxy.port||proxy.username||proxy.password)unavailable();
      return {...worker,env:{...env,DSH_VISION_VERIFIED_LOCAL_PORT:proxy.port}};
    },
    attest(){return fs.existsSync(work) && verified(bin,'DSH.ImageAttachmentReader.exe',pin.reader)===readerPath;}
  };
}

// A single dedicated Windows profile is shared by all authorized chats. Only
// this queue is serialized. It never blocks ordinary agent or text workers.
function reservation() {
  let tail=Promise.resolve();
  return async signal=>{
    let next;
    const slot=new Promise(r=>{next=r;});
    const previous=tail;tail=previous.then(()=>slot);
    let stop;
    try {
      await Promise.race([previous,new Promise((_,reject)=>{
        stop=()=>reject(signal.reason);signal.addEventListener('abort',stop,{once:true});if(signal.aborted)stop();
      })]);
      return next;
    } catch(e){next();throw e;}
    finally{signal.removeEventListener('abort',stop);}
  };
}
export function createManagedImages(runtime,config,transport) {
  if(!transport)return null;
  const reserve=reservation();
  const activity=new Map();
  function onActivity(task,initial){
    const now=new Date().toISOString();
    if(!initial&&!activity.has(task.id))return;
    const info=activity.get(task.id)??{...initial,id:task.id,backend:task.backend,created_at:now,
      title:(task.generate?'生图 · 参考图 ':task.sourceJob?'设计 · 附件 ':'看图 · ')+task.count+' 张 · '+initial.model};
    const status=task.status==='preparing'?'starting':task.status;
    const pending=['starting','running'].includes(status);
    activity.set(task.id,{...info,status,ended_at:pending?null:now,error_code:task.safe?.error_code??null});
    if(activity.size>128)for(const [key,row] of activity){if(row.ended_at){activity.delete(key);break;}}
    runtime.emit?.('change');
  }
  function plan(actor,args,workspace,id) {
    const provider=config.pool.providers?.[normalizeBackend(args.backend)];
    if (actor.source!=='subscription' || !transport.generation || !provider?.enabled ||
        !provider.strictTextOnly || !provider.requireUsageConsent || !isAntigravityGeneration(args)) unavailable();
    validateImageRequest(args);
    return outputPlan(workspace,args,id);
  }
  function authorize(actor,args,id) {
    if(runtime.closing || !actor.hostContext || !runtime.workspacePolicy) unavailable();
    const {scope,session_id:owner,source,hostContext:ctx}=actor;
    if(scope!==ctx.rootId || owner!==ctx.childId || !['subscription','api'].includes(source)) unavailable();
    const backend=normalizeBackend(args.backend), key=args.idempotencyKey;
    const generate=isAntigravityGeneration(args);
    if(!validKey(key)||!['gemini','antigravity-claude'].includes(backend) ||
      ['dsfId','controllerEpoch','workBuddyContinuationKey','providerChildren','sessionId'].some(k=>args[k]!==undefined) ||
      (!generate && (['writes','commands','writeScopes'].some(k=>args[k]!==undefined) || (args.purpose!==undefined && !['general','image_recognition'].includes(args.purpose)))) ||
      (args.coordinatorMode!==undefined && args.coordinatorMode!==source)) invalid();
    const prompt=source==='api'?args.goal:args.prompt;
    if(typeof prompt!=='string'||!prompt.trim()||redact(prompt)!==prompt||Buffer.byteLength(prompt)>38000||
       (source==='api' && (typeof args.acceptance!=='string'||!args.acceptance.trim()||Buffer.byteLength(args.acceptance)>5000||redact(args.acceptance)!==args.acceptance)) ||
       (source==='api'?args.prompt!==undefined:args.goal!==undefined))invalid();
    const choice=runtime.taskPath(actor,pathFields(args),backend);
    assertAgentAllowed(choice,backend);
    const caller=authorizeDispatchCaller(choice,ctx);
    // These calls are direct reviews by an authorized executor caller, never
    // an implicit switch away from an API coordinator or an extra API charge.
    if(source==='subscription')runtime.assertNativeSource(actor,key,choice,args.coordinatorMode);
    else if(!runtime.solCoordinator || (choice.dispatchVia!=='entry' && caller.role!=='sol')) {
      deny('DISPATCH_PATH_CALLER_DENIED','Image review requires the verified Sol caller or an authorized direct executor path.');
    }
    if(runtime.solCoordinator?.journal.get(scope,key)||runtime.recordedProvider(scope,key)||
       Object.values(runtime.state.tasks).some(t=>t.scope===scope&&t.idempotency_key===key))
      deny('PROVIDER_IMAGE_TASK_CONFLICT','This key already belongs to another task.');
    const workspace=runtime.taskWorkspace(actor,args.cwd);
    const output=generate ? plan(actor,args,workspace,id) : null;
    const provider=config.pool.providers?.[backend];
    if(!provider?.enabled||!provider.strictTextOnly||!provider.requireUsageConsent) unavailable();
    let model;
    if(backend==='gemini'){
      model=runtime.workerSettings(scope,backend,args).model;
    } else {
      if(args.settingsRef!==undefined)invalid();
      model=args.model??provider.model;
      if(args.reasoningEffort!==undefined){
        if(!['low','medium','high','xhigh','max'].includes(args.reasoningEffort))invalid();
        if(args.model===undefined || !/-(?:low|medium|high|xhigh|max)$/.test(model))model=model.replace(/-(?:low|medium|high|xhigh|max)$/,'')+'-'+args.reasoningEffort;
        else if(!model.endsWith('-'+args.reasoningEffort))invalid();
      }
      if(!/^claude-[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,112}$/.test(model)||redact(model)!==model)invalid();
    }
    const timeoutMs=args.timeoutMs??360000;
    if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>3600000)invalid();
    return {backend,model,allowedRoot:workspace.cwd,linkRoot:workspace.root,emptyWorkspace:transport.emptyWorkspace,timeoutMs:Math.min(600000,timeoutMs),
      output,scopeEvidence:[source,choice,workspace.root,timeoutMs,args.settingsRef??null,!!ctx.secondaryProfile,
        ...(generate ? ['image_generation', args.writes?.length ? output.relative : null] : [])],
      recheck:()=>{
        runtime.workspacePolicy.recheck(workspace.root,workspace.cwd);
        const fresh=runtime.taskWorkspace(actor,workspace.cwd);
        if (fresh.root!==workspace.root) unavailable();
        if (generate) return plan(actor,args,fresh,id);
      }};
  }
  const hosts=Object.fromEntries(['pool','sol'].map(entry=>[entry,createIsolatedImageHost({
    ...transport,entry,reserve,authorize,onActivity,reviewOnly:true,allowLockedSelection:true,timeoutMs:360000,
    attest(grant,ctx){grant.recheck();return transport.attest(grant,ctx);}
  })]));
  return {
    preflight(actor,args,workspace) {
      const output=plan(actor,args,workspace,'preview');
      if (args.writes?.length) ensureNewOutput(output);
      const backend=normalizeBackend(args.backend);
      const model=backend==='gemini'?runtime.workerSettings(actor.scope,backend,args).model:args.model??config.pool.providers[backend].model;
      return {ok:true,schema:workspace.grant.schema,model_call:false,task_created:false,purpose:'image_generation',
        backend,configured_model:model,model_availability:'not_checked',transport:'agy-acp-generate-image',
        project_root:workspace.root,cwd:workspace.cwd,task:output.task,output_auto_named:!args.writes?.length};
    },
    readAttachments(options) {
      return readImageAttachments({...options,readerPath:transport.readerPath});
    },
    snapshot(scope){
      const tasks=[...activity.values()].filter(t=>scope===undefined||scope===t.scope);
      return {tasks,sessions:tasks.map(t=>({
        id:providerSessionKey(t.backend,t.scope,t.id),kind:'provider',name:t.title,name_source:'task',
        backend:t.backend,model:t.model,schedule_scope:t.scope,session_id:null,state:t.ended_at?'idle':t.status,
        active_task_id:t.ended_at?null:t.id,last_activity_at:t.ended_at??t.created_at,usage:null,tasks:[t]
      }))};
    },
    capabilities(){return {schema:1,transport:'agy-acp',model_selection:'provider',catalog_exhaustive:false,
      workspace_tools:Object.entries(config.pool.providers).filter(([,v])=>v.enabled&&v.nativeTools).map(([k])=>k),
      dsf:{transport:'openai-chat-completions',file_tool:'read_image',inline_attachments:true,output:'provider-tools'},
      models:[...new Set([...GEMINI_CATALOG,...claudes,...Object.values(config.pool.providers).flatMap(p=>p.models??[])])].filter(m=>
      config.pool.providers[m.startsWith('gemini-')?'gemini':'antigravity-claude']?.enabled),
      per_task_consent:true,structured_ui_review:!transport.answerImages,visual_answers:!!transport.answerImages,
      image_generation:transport.generation ? {backends:['Gemini','Antigravity Claude'],purpose:'image_generation',reference_images:[0,4],formats:['png','jpeg'],
        output:'generated_image',permissionMode:'workspace-write',tool:'generate_image',
        diagnostics:['generation_reason','reason_source','reference_handoff']} : false,
      max_images:4,active:hosts.pool.active()+hosts.sol.active()};},
    owns(scope,key){return validKey(key) && hosts.pool.owns(scope,key);},
    call(actor,action,input) {
      if(!actor?.hostContext || !['subscription','api'].includes(actor.source))unavailable();
      const host=actor.source==='subscription'?hosts.pool:hosts.sol;
      if(action==='capabilities')return this.capabilities();
      if(action==='start'){
        const files=validateImageRequest(input)??(input[studioSource] && input.acceptAntigravityUsage===true && input.permissionMode==='read-only' && input.capability==='text-only'?[]:null);
        if(!files)invalid();
        const id={...actor,rootId:actor.scope,childId:actor.session_id};
        return host.submit(id,input,files,false);
      }
      if(!['get','wait','cancel'].includes(action))invalid();
      if(action==='wait')validateWaitMs(input.waitMs??25000);
      return host.observe(actor.hostContext,{...input,waitMs:input.waitMs??25000},action);
    },
    async close(){await Promise.all([hosts.pool.close(),hosts.sol.close()]);}
  };
}
