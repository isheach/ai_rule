import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { providerError, SAFE_PROVIDER_KEY } from './config.mjs';
import { createIsolatedImageHost } from './isolated-image-host.mjs';
import { validateImageRequest } from './image-admission.mjs';
import { normalizeBackend } from '../dispatch/policy.mjs';
import { pathFields, authorizeDispatchCaller, assertAgentAllowed } from '../dispatch/path.mjs';
import { GEMINI_CATALOG } from '../model-settings.mjs';
import { redact } from '../dsh/core.mjs';
import { validateWaitMs } from '../task-lifecycle.mjs';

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
  return {readerPath,stateDirectory,emptyWorkspace:bin,afterExit:recover,
    launch(grant){
      recover();
      verified(bin,'VisionWorker.exe',pin.worker);verified(bin,'DSH.ImageAttachmentReader.exe',pin.reader);
      const proxy=new URL(config.pool.providers[grant.backend].proxy);
      if(proxy.protocol!=='http:'||proxy.hostname!=='127.0.0.1'||!proxy.port||proxy.username||proxy.password)unavailable();
      return {executable,args:[],env:{...env,DSH_VISION_VERIFIED_LOCAL_PORT:proxy.port},requireNativeWorker:true};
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
  function authorize(actor,args) {
    if(runtime.closing || !actor.hostContext || !runtime.workspacePolicy) unavailable();
    const {scope,session_id:owner,source,hostContext:ctx}=actor;
    if(scope!==ctx.rootId || owner!==ctx.childId || !['subscription','api'].includes(source)) unavailable();
    const backend=normalizeBackend(args.backend), key=args.idempotencyKey;
    if(!validKey(key)||!['gemini','antigravity-claude'].includes(backend) ||
      ['dsfId','controllerEpoch','workBuddyContinuationKey','providerChildren','sessionId','writes','commands','writeScopes'].some(k=>args[k]!==undefined) ||
      (args.purpose!==undefined && args.purpose!=='general') ||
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
    const provider=config.pool.providers?.[backend];
    if(!provider?.enabled||provider.version!=='1.5.25'||!provider.strictTextOnly||!provider.requireUsageConsent) unavailable();
    let model;
    if(backend==='gemini'){
      model=runtime.workerSettings(scope,backend,args).model;
      if(!GEMINI_CATALOG.includes(model))invalid();
    } else {
      if(args.settingsRef!==undefined)invalid();
      model=args.model??provider.model;
      if(args.reasoningEffort!==undefined){
        if(!['low','medium','high'].includes(args.reasoningEffort))invalid();
        if(args.model===undefined || /^(?:claude-)?(?:sonnet|opus)-5-5$/.test(model))model=model.replace(/-(?:low|medium|high)$/,'')+'-'+args.reasoningEffort;
        else if(!model.endsWith('-'+args.reasoningEffort))invalid();
      }
      if(!claudes.includes(model))deny('PROVIDER_MODEL_UNAVAILABLE','Select a registered Antigravity Claude model and effort.');
    }
    if(!provider.models?.includes(model))deny('PROVIDER_MODEL_UNAVAILABLE','The requested model is not registered.');
    const timeoutMs=args.timeoutMs??150000;
    if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>3600000)invalid();
    return {backend,model,allowedRoot:workspace.cwd,emptyWorkspace:transport.emptyWorkspace,timeoutMs:Math.min(150000,timeoutMs),
      scopeEvidence:[source,choice,workspace.root,timeoutMs,args.settingsRef??null,!!ctx.secondaryProfile],
      recheck:()=>{
        runtime.workspacePolicy.recheck(workspace.root,workspace.cwd);
        if (runtime.taskWorkspace(actor,workspace.cwd).root!==workspace.root) unavailable();
      }};
  }
  const hosts=Object.fromEntries(['pool','sol'].map(entry=>[entry,createIsolatedImageHost({
    ...transport,entry,reserve,authorize,reviewOnly:true,allowLockedSelection:true,timeoutMs:150000,
    attest(grant,ctx){grant.recheck();return transport.attest(grant,ctx);}
  })]));
  return {
    capabilities(){return {schema:1,transport:'agy-acp',models:[...GEMINI_CATALOG,...claudes].filter(m=>
      config.pool.providers[m.startsWith('gemini')?'gemini':'antigravity-claude']?.models?.includes(m)),
      per_task_consent:true,structured_ui_review:true,max_images:4,active:hosts.pool.active()+hosts.sol.active()};},
    owns(scope,key){return validKey(key) && hosts.pool.owns(scope,key);},
    call(actor,action,input) {
      if(!actor?.hostContext || !['subscription','api'].includes(actor.source))unavailable();
      const host=actor.source==='subscription'?hosts.pool:hosts.sol;
      if(action==='capabilities')return this.capabilities();
      if(action==='start'){
        const files=validateImageRequest(input);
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
