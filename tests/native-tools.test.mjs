import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareDsfChat,currentToolDiagnostic} from '../bridges/runtime/dsf-chat.mjs';
import {providerDiagnostic} from '../bridges/provider/provider-outcome.mjs';
import {providerPermissions,validateProviderAdmission} from '../bridges/provider/config.mjs';
import {ProviderStream} from '../bridges/provider/protocol.mjs';
import {validateImageRequest,nativeFileTask,dsfAttachmentPaths} from '../bridges/provider/image-admission.mjs';
import {resolveDispatch} from '../bridges/dispatch/policy.mjs';
import {evidence} from '../bridges/studio/evidence.mjs';
import {chooseWindowsVpn,googleProxy} from '../bridges/provider/antigravity-network.mjs';
import {resolveSettings} from '../bridges/model-settings.mjs';

const img={type:'image_url',image_url:{url:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='}};
const tools=['read_image','future_tool'].map(name=>({type:'function',function:{name}}));
const msg={role:'user',content:'test'};
test('a replayed failure cannot mask a current file permission error',()=>{
  const old={role:'tool',content:'Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(project)'};
  const denied={role:'tool',content:[{type:'text',text:'PermissionError: [Errno 13] Permission denied'}]};
  assert.equal(currentToolDiagnostic([msg,old]),'WINDOWS_WORKSPACE_ACL_DENIED');
  assert.equal(currentToolDiagnostic([old,msg]),null);
  assert.equal(currentToolDiagnostic([old,msg,denied]),'FILE_ACCESS_DENIED');
  assert.equal(currentToolDiagnostic([msg,old,{role:'user',content:[{type:'text',text:'Attached image(s) from tool result:'},img]}]),'WINDOWS_WORKSPACE_ACL_DENIED');
});
test('the current turn carries pixels and the installed tool registry unmodified',()=>{
  const body={tools,tool_choice:tools[0],messages:[msg,{role:'tool',content:[img]},{role:'tool',content:'done'}]};
  const before=structuredClone(body);
  const out=prepareDsfChat(body,[img]);
  assert.deepEqual(body,before);
  assert.deepEqual(out.body.tools,tools);
  assert.deepEqual(out.body.tool_choice,tools[0]);
  assert.equal(out.images,2);
  assert.equal(out.omitted,0);
  assert.equal(out.body.messages.at(-1).role,'user');
  assert.deepEqual(out.body.messages.at(-1).content,[img]);
  assert.deepEqual(out.body.messages[0].content,[{type:'text',text:'test'},img]);
  const past=prepareDsfChat({messages:[{role:'user',content:[img]},msg]});
  assert.equal(past.omitted,1);
  assert.doesNotMatch(JSON.stringify(past.body),/base64/);
  assert.equal(prepareDsfChat({messages:[{role:'user',content:[{...img,image_url:{url:'file:///x'}}]}]}).code,'DSH_IMAGE_MESSAGE_INVALID');
});
test('explicit tool jobs and attachment consent preserve their source',()=>{
  const files={imageAttachments:[{relativePath:'cover.png'}],acceptImageAttachments:true};
  assert.deepEqual(dsfAttachmentPaths(files),['cover.png']);
  assert.throws(()=>dsfAttachmentPaths({...files,acceptImageAttachments:false}));
  assert.throws(()=>dsfAttachmentPaths({...files,imageAttachments:[{relativePath:'../escape.png'}]}));
  for(const backend of ['Gemini','Antigravity Claude']){
    const req={...files,backend,acceptAntigravityUsage:true,prompt:'edit',capability:'workspace-write'};
    assert.ok(nativeFileTask(req).prompt.includes('cover.png'));
    assert.throws(()=>nativeFileTask({...req,acceptAntigravityUsage:false}));
    const generation={...req,purpose:'image_generation'};
    assert.equal(nativeFileTask(generation),null);
    assert.deepEqual(validateImageRequest(generation),['cover.png']);
    assert.equal(resolveDispatch({backend,purpose:generation.purpose}).executor.transport,'agy-acp-generate-image');
  }
  assert.equal(resolveDispatch({purpose:'image_recognition'}).executor,null);
});
test('a new CLI tool or an unknown model slug does not require a new manifest',()=>{
  const cfg={enabled:true,strictTextOnly:true,nativeTools:true,requireUsageConsent:true,capabilities:{readOnly:false,workspaceWrite:false}};
  const backend='gemini',model='gemini-next-future-high';
  assert.equal(resolveSettings(backend,{model}).model,model);
  assert.equal(providerPermissions({backend},cfg,true).capability,'workspace-write');
  assert.equal(providerPermissions({backend},cfg,false).capability,'workspace-read');
  assert.equal(providerPermissions({backend,capability:'text-only'},cfg,true).capability,'text-only');
  const task={backend,model,cwd:process.cwd(),commands:[],acceptAntigravityUsage:true,capability:'workspace-write'};
  assert.equal(validateProviderAdmission(task,cfg,true),model);
  assert.throws(()=>validateProviderAdmission(task,cfg,false));
  const stream=new ProviderStream(task,{model,nativeTools:true,tools:[]},{onSession(){},onReady(){},onScopeMismatch:f=>assert.fail(f)});
  stream.init({model,cwd:task.cwd,permission_mode:'request-review',tools:['future_tool']},'b19a8e6a-e035-4644-b0b8-00e191a5ef71','request-review');
  stream.tool('future_tool');
  assert.equal(stream.toolRequests.get('future_tool'),1);
});
test('a wrapped rejection never counts as a successful visual answer',()=>{
  const response='⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.';
  assert.equal(providerDiagnostic(response),'PROVIDER_REGION_UNAVAILABLE');
  assert.equal(providerDiagnostic('RESOURCE_EXHAUSTED (code 429): unavailable'),'PROVIDER_RATE_LIMIT');
  assert.equal(providerDiagnostic('Review the text '+response),null);
  const stream=new ProviderStream({backend:'gemini',capability:'text-only'},{permissionMode:'strict'},{});
  stream.initialized=true;
  stream.gemini({event:'result',result:{status:'SUCCESS',response}});
  const out=stream.finish(0,null);
  assert.equal(out.status,'failed');
  assert.equal(out.answer,null);
  assert.equal(out.error_code,'PROVIDER_REGION_UNAVAILABLE');
});
test('bitmap attribution requires a successful Google tool record, not the selected chat model',()=>{
  const r={backend:'antigravity-claude',status:'completed',purpose:'image_generation',dispatched:true,
    generated_image:{sha256:'a'.repeat(64),bytes:129,mime_type:'image/png'}};
  const receipt=evidence(r);
  assert.match(receipt.steps[0],/Claude.*generate_image/);
  assert.equal(receipt.returned_model,null);
  assert.equal(evidence({...r,status:'failed'}).output,null);
  assert.equal(evidence({...r,generated_image:{sha256:'a'.repeat(64)}}).output,null);
});

test('Windows VPN preference applies only to opted-in Google clients',()=>{
  const both={tunnelReady:true,proxyEnabled:true,localPort:10808,ownedByV2rayN:true};
  assert.equal(chooseWindowsVpn(both),undefined);
  const backup={...both,tunnelReady:false};
  assert.equal(chooseWindowsVpn(backup),'http://127.0.0.1:10808');
  for (const bad of [{ownedByV2rayN:false},{proxyEnabled:false},{localPort:65536},{localPort:0}])
    assert.throws(()=>chooseWindowsVpn({...backup,...bad}),{code:'PROVIDER_IMAGE_NETWORK_UNAVAILABLE'});
  assert.equal(googleProxy({}),undefined);
  assert.equal(googleProxy({proxy:'http://127.0.0.1:9090'}),'http://127.0.0.1:9090');
});
