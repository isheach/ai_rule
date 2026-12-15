import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { crc32, deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { issueContext } from '../bridges/pool/context.mjs';
import { loadPoolConfig } from '../bridges/pool/service.mjs';
import { loadSolConfig } from '../bridges/sol/config.mjs';
import { createManagedImages } from '../bridges/provider/managed-images.mjs';
import { parseReview } from '../bridges/provider/vision-review.mjs';
import { dispatchPath } from '../bridges/dispatch/path.mjs';
import { resolveDispatch } from '../bridges/dispatch/policy.mjs';
import { localExecutionGrant, executionScope } from '../bridges/execution-permissions.mjs';
import { collectGeneratedImage, stageReferences, outputPlan } from '../bridges/provider/image-generation.mjs';
import { validateImageRequest } from '../bridges/provider/image-admission.mjs';
import { createHash } from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const readerPath = process.env.DSH_TEST_IMAGE_READER;
const [rootId, owner, other] = [31, 32, 33].map(n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0'));
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQgJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCCiiivGP0I/9k=', 'base64');
const doWindows = process.platform === 'win32' && Boolean(readerPath);

function imageChunk(label, contents) {
  const chunk = Buffer.concat([Buffer.from(label), contents]);
  const size = Buffer.alloc(4), checksum = Buffer.alloc(4);
  size.writeUInt32BE(contents.length);
  checksum.writeUInt32BE(crc32(chunk));
  return Buffer.concat([size, chunk, checksum]);
}

function imagePng() {
  const dimensions = Buffer.alloc(13);
  dimensions.writeUInt32BE(3);
  dimensions.writeUInt32BE(2, 4);
  dimensions[8] = 8;
  dimensions[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), imageChunk('IHDR', dimensions),
    imageChunk('tEXt', Buffer.from('test\0fixture-hidden-metadata')), imageChunk('IDAT', deflateSync(Buffer.alloc(20))),
    imageChunk('IEND', Buffer.alloc(0))]);
}

function configuredCase(t) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const base = fs.mkdtempSync(path.join(temp, 'dsh-vision-e2e-'));
  t.after(() => {
    assert.equal(path.dirname(base), temp);
    assert.match(path.basename(base), /^dsh-vision-e2e-[a-z0-9]+$/i);
    fs.rmSync(base, { force: true, recursive: true });
  });
  const allowedRoot = path.join(base, 'in'), emptyWorkspace = path.join(base, 'empty'), outside = path.join(base, 'out');
  const sessionsRoot = path.join(base, 'sessions');
  const day = path.join(sessionsRoot, '2026', '12', '07');
  for (const directory of [allowedRoot, emptyWorkspace, outside, day]) fs.mkdirSync(directory, { recursive: true });
  const rollouts = [[rootId, 'vscode'], ...[owner, other].map(id => [id, { subagent: { thread_spawn: { parent_thread_id: rootId } } }])];
  for (const [id, source] of rollouts) {
    fs.writeFileSync(path.join(day, `rollout-2026-12-07T00-00-00-${id}.jsonl`),
      JSON.stringify({ type: 'session_meta', payload: { id, source, cwd: allowedRoot } }) + '\n');
  }
  const png = imagePng();
  fs.writeFileSync(path.join(allowedRoot, 'candidate.png'), png);
  fs.writeFileSync(path.join(allowedRoot, 'candidate.jpg'), jpeg);
  fs.writeFileSync(path.join(outside, 'foreign.png'), png);
  fs.symlinkSync(outside, path.join(allowedRoot, 'linked'), 'junction');
  const poolConfig = path.join(base, 'pool.json'), solConfig = path.join(base, 'sol.json');
  fs.writeFileSync(poolConfig, JSON.stringify({ pool_root: path.join(base, 'pool'), dsh_entry: path.join(here, 'mock-dsh.mjs'),
    schedule_config: path.resolve(here, '..', 'config', 'offpeak.schedule.json'), workspace_root: allowedRoot,
    context_dir: path.join(base, 'contexts'), allow_write: false, running_cap: 2, ttl_hours: 24 }));
  fs.writeFileSync(solConfig, JSON.stringify({ state_dir: path.join(base, 'sol-state'), pool_config: poolConfig,
    openai: { model: 'gpt-6.2-sol', reasoning_effort: 'max', credential_source: 'windows-broker' } }));
  const fixture = path.join(base, 'native-fixture.json');
  const stateDirectory = path.join(base, 'private-image-receipts'), providerMarker = path.join(base, 'synthetic-received-count.jsonl');
  fs.writeFileSync(fixture, JSON.stringify({ readerPath, root: rootId, children: [owner, other], allowedRoot, emptyWorkspace,
    sessionsRoot, poolConfig, solConfig, stateDirectory, providerMarker }));
  const makeContext = (kind, child = owner) => issueContext({ config: kind === 'pool' ? loadPoolConfig(poolConfig) : loadSolConfig(solConfig).contextConfig,
    purpose: kind === 'pool' ? 'dsh-root-pool' : 'sol-coordinator', sessionsRoot, env: { CODEX_THREAD_ID: child } }).context_ref;
  return { base, allowedRoot, emptyWorkspace, outside, fixture, makeContext, stateDirectory, providerMarker };
}

async function client(kind, fixture) {
  const child = spawn(process.execPath, [path.join(here, 'image-mcp-host-fixture.mjs'), kind, fixture], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc']
  });
  const events = [], pending = new Map();
  let stderr = '', id = 0;
  const done = once(child, 'close');
  child.stdin.on('error', () => {});
  child.stderr.on('data', buffer => { stderr += buffer.toString(); });
  child.on('message', message => { if (message.fixture === 'dispatched') events.push(message.taskId); });
  createInterface({ input: child.stdout }).on('line', line => {
    const envelope = JSON.parse(line);
    pending.get(envelope.id)?.(envelope);
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const index = ++id, timeout = setTimeout(() => {
      pending.delete(index);
      reject(Error(`Isolated ${kind} MCP ${method} did not respond. ${stderr}`));
    }, 9000);
    pending.set(index, result => { clearTimeout(timeout); pending.delete(index); resolve(result); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id: index, params }) + '\n');
  });
  const call = async (name, args) => {
    const { result, error } = await rpc('tools/call', { name, arguments: args });
    assert.ok(result, error?.message);
    const code = result.isError ? result.structuredContent?.error?.code ?? result.structuredContent?.error_code : undefined;
    if (code) return { wire: JSON.stringify(result), code, body: null };
    let body;
    try { body = JSON.parse(result.content[0].text); } catch (error) { if (!result.isError) throw error; }
    return { wire: JSON.stringify(result), code, body: body ?? null };
  };
  async function close() {
    child.stdin.end();
    if (!await Promise.race([done, delay(1800, null, { ref: false })])) child.kill();
    await done;
  }
  async function terminate() { child.kill('SIGKILL'); await done; }
  try {
    const ready = await rpc('initialize', { protocolVersion: '2025-06-18' });
    assert.ok(ready.result, stderr);
    return { call, close, events, terminate };
  } catch (error) { await close(); throw error; }
}

const modes = {
  pool: { start: 'start_pool_task', run: 'run_pool_task', get: 'get_pool_task', cancel: 'cancel_pool_task' },
  sol: { start: 'start_sol_coordination', run: 'run_sol_coordination', get: 'get_sol_coordination', cancel: 'cancel_sol_coordination' }
};

function processExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
}

test('image reports only contain bounded UI labels, never untrusted OCR or model text',()=>{
  const item={image:1,area:'center',issue:'clutter',priority:'high',action:'simplify'};
  const report=x=>JSON.stringify({verdict:'needs_review',findings:[x],notes:'not part of receipt'});
  assert.deepEqual(parseReview(report(item),1),{verdict:'needs_review',findings:[item]});
  for(const x of [{...item,area:'private'},{...item,image:2},{...item,reason:'copied OCR'}])
    assert.throws(()=>parseReview(report(x),1),{code:'PROVIDER_IMAGE_OUTCOME_UNCONFIRMED'});
});

const art={backend:'Gemini',purpose:'image_generation',capability:'workspace-write',permissionMode:'workspace-write',
  acceptAntigravityUsage:true,model:'gemini-4-neon-xhigh'};
test('explicit Gemini generation is separate from explicitly selected Terra, review, and text routes',()=>{
  const task={purpose:art.purpose,backend:art.backend,dispatchVia:'entry'};
  assert.equal(resolveDispatch(task).executor.transport,'agy-acp-generate-image');
  assert.equal(resolveDispatch({purpose:task.purpose,backend:'Terra'}).executor.backend,'terra');
  assert.throws(()=>resolveDispatch({...task,source:'api'}),{code:'DISPATCH_BACKEND_PURPOSE_CONFLICT'});
  assert.throws(()=>resolveDispatch({...task,allowedAgents:['dsh']}));
  assert.throws(()=>resolveDispatch({...task,stopAt:'astra'}));
  assert.deepEqual(validateImageRequest(art),[]);
  assert.equal(validateImageRequest({...art,purpose:'general'}),null);
  assert.throws(()=>validateImageRequest({...art,commands:['hello']}));
  assert.throws(()=>validateImageRequest({...art,acceptAntigravityUsage:false}));
  assert.throws(()=>validateImageRequest({...art,imageAttachments:[{relativePath:'a.png'}]}));
  const cwd=fs.realpathSync.native(process.cwd());
  const grant=localExecutionGrant({workspaceRoot:cwd,cwd,write:true});
  assert.throws(()=>executionScope(grant,art),{code:'PROVIDER_SCOPE_UNSUPPORTED'});
  assert.match(outputPlan({grant,cwd},art,'simple').file,/gemini-simple.png$/);
  assert.throws(()=>outputPlan({grant,cwd},{...art,writes:[{mode:'create',path:path.join(cwd,'x.cmd')}]},'simple'));
  assert.throws(()=>outputPlan({grant:localExecutionGrant({workspaceRoot:cwd,cwd}),cwd},art,'simple'));
});

test('central Gemini renderer requires the real image event and file, preserves references and replays the original receipt',
  {skip:!doWindows},async t=>{
    const f=configuredCase(t),cwd=f.allowedRoot;
    const actor={scope:rootId,session_id:owner,source:'subscription',
      hostContext:{rootId,childId:owner,chainLength:2,caller:{role:'sol'}}};
    const workspace={cwd,root:cwd,grant:localExecutionGrant({workspaceRoot:cwd,cwd,write:true})};
    const runtime={workspacePolicy:{recheck(){}},assertNativeSource(){},state:{tasks:{}},taskWorkspace:()=>workspace,
      taskPath:()=>dispatchPath({dispatchVia:'sol',allowedAgents:['gemini']}),recordedProvider(){},workerSettings:()=>({model:art.model})};
    const cfg={pool:{providers:{gemini:{enabled:true,strictTextOnly:true,requireUsageConsent:true}}}};
    const create=()=>createManagedImages(runtime,cfg,{stateDirectory:f.stateDirectory,emptyWorkspace:f.emptyWorkspace,readerPath,
      generation:true,answerImages:true,attest:()=>true,
      launch:grant=>({executable:process.execPath,args:[path.join(here,'image-mcp-acp-fixture.mjs'),f.providerMarker],env:process.env,
        stageImages:(images,signal)=>stageReferences(f.emptyWorkspace,images,readerPath,signal),
        collectImage:async(sessionId,signal)=>{
          const brain=fs.mkdtempSync(path.join(f.base,'brain-'));
          const dir=path.join(brain,sessionId);fs.mkdirSync(dir);
          if (!grant.output.file.endsWith('absent.png')) fs.writeFileSync(path.join(dir,'render.jpg'),jpeg);
          return collectGeneratedImage({brain,sessionId,signal,readerPath,format:grant.output.format});
        }})});
    const m=create();
    const request=key=>({...art,idempotencyKey:key,cwd,prompt:'test '+key,writes:[{mode:'create',path:path.join(cwd,key+'.png')}]});
    const run=async req=>{
      await m.call(actor,'start',req);
      return m.call(actor,'wait',{idempotencyKey:req.idempotencyKey,waitMs:10000});
    };
    assert.equal(m.preflight(actor,request('first'),workspace).model_availability,'not_checked');
    assert.throws(()=>m.preflight(actor,{...art,writes:[{mode:'create',path:path.join(cwd,'linked','x.png')}]},workspace));
    const first=await run(request('first'));
    assert.equal(first.status,'completed',JSON.stringify(first));
    assert.equal(first.attachments,0);
    assert.equal(first.reference_handoff,'none');
    const file=fs.readFileSync(path.join(cwd,'first.png'));
    assert.equal(file.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.equal(first.generated_image.sha256,createHash('sha256').update(file).digest('hex'));
    assert.equal(first.generated_image.relative_path,'first.png');
    assert.equal((await m.call(actor,'start',request('first'))).replayed,true);
    await assert.rejects(m.call(actor,'start',{...request('first'),idempotencyKey:'different'}),{code:'PROVIDER_IMAGE_OUTPUT_EXISTS'});
    await assert.rejects(m.call(actor,'start',{...request('second'),idempotencyKey:'first',prompt:'test first'}),{code:'PROVIDER_IMAGE_TASK_CONFLICT'});
    assert.equal(fs.readFileSync(f.providerMarker,'utf8'),'generation\n');
    const other=await run({...request('second'),acceptImageAttachments:true,imageAttachments:[{relativePath:'candidate.png'}]});
    assert.equal(other.status,'completed',JSON.stringify(other));
    assert.equal(other.attachments,1);
    assert.equal(other.reference_handoff,'matched');
    const failures=[];
    for(const [key,reason,source] of [['failed-tool','rate_limit','tool_event'],['failed-late','reference_path','model_report'],
        ['failed-silent','not_reported','none'],['failed-double','not_reported','none']]) {
      const sent=fs.readFileSync(f.providerMarker,'utf8').length;
      const result=await run(request(key));
      assert.equal(result.error_code,'PROVIDER_IMAGE_GENERATION_FAILED',JSON.stringify(result));
      assert.equal(result.failure_stage,'generate_image');
      assert.equal(result.generation_reason,reason);
      assert.equal(result.reason_source,source);
      assert.equal(result.dispatched,true);
      assert.equal(result.generated_image,undefined);
      assert.equal(fs.existsSync(request(key).writes[0].path),false);
      assert.equal(fs.readFileSync(f.providerMarker,'utf8').length,sent+'generation\n'.length);
      assert.doesNotMatch(JSON.stringify(result),/secret-private-name/);
      failures.push(result);
    }
    for(const [key,code] of [['absent','PROVIDER_IMAGE_OUTPUT_MISSING'],['text-only','PROVIDER_IMAGE_GENERATION_MISSING'],['other-tool','PROVIDER_ACP_SCOPE_DENIED']]){
      const failed=await run(request(key));
      assert.equal(failed.error_code,code,JSON.stringify(failed));
      assert.equal(fs.existsSync(request(key).writes[0].path),false);
    }
    await m.close();
    const reopened=create();
    for (const failed of failures) {
      const saved=reopened.call(actor,'get',{taskId:failed.task_id});
      assert.deepEqual(saved,failed);
    }
    assert.deepEqual(reopened.call(actor,'get',{taskId:first.task_id}).generated_image,first.generated_image);
    await reopened.close();
  });

test('JPEG DPI metadata cannot shrink the artwork into a corner during conversion', {skip:!doWindows},async t=>{
  const f=configuredCase(t);
  const dense=Buffer.from(jpeg);
  assert.equal(dense.subarray(6,10).toString(),'JFIF');
  dense[13]=1;
  dense.writeUInt16BE(300,14);
  dense.writeUInt16BE(300,16);
  const outputs=[];
  for(const [sessionId,bytes] of [['ordinary',jpeg],['highdpi',dense]]){
    const root=path.join(f.base,sessionId);
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root,'result.jpg'),bytes);
    outputs.push(await collectGeneratedImage({brain:f.base,sessionId,readerPath,format:'png'}));
  }
  assert.deepEqual(outputs[1].bytes,outputs[0].bytes);
});

for (const [kind, tools] of Object.entries(modes)) {
  test(kind+' managed vision locks session selection, checks permissions, refuses drift, and reserves sent keys',
    {skip:!doWindows},async t=>{
      const f=configuredCase(t), scope=rootId;
      const cred={scope,session_id:owner,source:kind==='pool'?'subscription':'api',
        hostContext:{rootId:scope,childId:owner,chainLength:2,caller:{role:'sol'}}};
      const cfg={pool:{providers:{'antigravity-claude':{enabled:true,version:'1.5.25',strictTextOnly:true,requireUsageConsent:true,
        model:'claude-opus-5-5-high',models:['claude-opus-5-5-high']}}}};
      const runtime={workspacePolicy:{recheck(){}},assertNativeSource(){},state:{tasks:{}},solCoordinator:{journal:{get(){}}},
        taskWorkspace(){return {cwd:f.allowedRoot,root:f.allowedRoot};},recordedProvider(){},
        taskPath:()=>dispatchPath({dispatchVia:'sol',allowedAgents:['antigravity-claude']})};
      const managed=createManagedImages(runtime,cfg,{stateDirectory:f.stateDirectory,emptyWorkspace:f.emptyWorkspace,readerPath,
        launch:()=>({executable:process.execPath,args:[path.join(here,'image-mcp-acp-fixture.mjs'),f.providerMarker],env:process.env}),attest:()=>true});
      const req={backend:'Antigravity Claude',idempotencyKey:'once',cwd:f.allowedRoot,
        permissionMode:'read-only',capability:'text-only',acceptAntigravityUsage:true,acceptImageAttachments:true,
        imageAttachments:[{relativePath:'candidate.png'}],...(kind==='pool'?{prompt:'synthetic-private-prompt sample'}:{goal:'synthetic-private-prompt sample',acceptance:'limited'})};
      assert.throws(()=>managed.call(cred,'start',{...req,acceptImageAttachments:false}),{code:'PROVIDER_IMAGE_CONSENT_REQUIRED'});
      const unlisted={...req,idempotencyKey:'unlisted',model:'claude-opus-5-5-low'};
      await managed.call(cred,'start',unlisted);
      const forwarded=await managed.call(cred,'wait',{idempotencyKey:unlisted.idempotencyKey});
      assert.equal(forwarded.status,'completed');
      assert.equal(forwarded.selected_model,unlisted.model);
      assert.equal(managed.snapshot(scope).sessions[0].model,unlisted.model);
      assert.equal(managed.snapshot('foreign').sessions.length,0);
      assert.ok(!JSON.stringify(managed.snapshot(scope)).includes('candidate.png'));
      const first=await managed.call(cred,'start',req);
      const query={taskId:first.task_id,idempotencyKey:req.idempotencyKey};
      const answer=await managed.call(cred,'wait',query);
      assert.equal(answer.status,'completed');
      assert.equal(answer.model_evidence,'locked_session_only');
      assert.equal(answer.actual_model,null);
      assert.equal(answer.selected_model,'claude-opus-5-5-high');
      assert.deepEqual(answer.findings,[]);
      assert.equal(managed.owns(scope,'once'),true);
      assert.equal((await managed.call(cred,'start',req)).replayed,true);
      assert.throws(()=>managed.call({...cred,hostContext:{...cred.hostContext,childId:other}},'get',query),{code:'PROVIDER_IMAGE_TASK_CONFLICT'});
      const drift={...req,idempotencyKey:'different', [kind==='pool'?'prompt':'goal']:'drift-case'};
      await managed.call(cred,'start',drift);
      const failed=await managed.call(cred,'wait',{idempotencyKey:'different'});
      assert.equal(failed.error_code,'PROVIDER_IMAGE_OUTCOME_UNCONFIRMED');
      assert.equal((await managed.call(cred,'start',drift)).replayed,true);
      assert.equal(fs.readFileSync(f.providerMarker,'utf8').trim().split('\n').length,3);
      const answers=createManagedImages(runtime,cfg,{stateDirectory:f.stateDirectory,emptyWorkspace:f.emptyWorkspace,readerPath,
        answerImages:true,launch:()=>({executable:process.execPath,args:[path.join(here,'image-mcp-acp-fixture.mjs'),f.providerMarker],env:process.env}),attest:()=>true});
      const ask={...req,idempotencyKey:'visual-qa',model:'claude-future-model-xhigh'};
      await answers.call(cred,'start',ask);
      const visual=await answers.call(cred,'wait',{idempotencyKey:ask.idempotencyKey});
      assert.equal(visual.status,'completed');
      assert.equal(visual.answer,'fixture visual answer');
      assert.equal(visual.usage.totalTokens,12);
      assert.equal((await answers.call(cred,'start',ask)).answer,visual.answer);
      assert.equal(JSON.stringify(answers.snapshot(scope)).includes(visual.answer),false);
      await answers.close();
      await managed.close();
    });
  test(`${kind} refuses missing or conflicting response model evidence without replaying a sent image`,
    { skip: !doWindows }, async t => {
      const f = configuredCase(t);
      const context = f.makeContext(kind);
      const host = await client(kind, f.fixture);
      try {
        for (const scenario of ['missing-id', 'wrong-id']) {
          const content = 'synthetic-private-prompt ' + scenario;
          const args = { context, cwd: f.allowedRoot, idempotencyKey: 'proof-' + scenario,
            backend: 'Antigravity Claude', imageAttachments: [{ relativePath: 'candidate.png' }],
            capability: 'text-only', permissionMode: 'read-only', acceptImageAttachments: true, acceptAntigravityUsage: true,
            ...(kind === 'pool' ? { prompt: content } : { goal: content, acceptance: 'Synthetic verdict only.' }) };
          const first = await host.call(tools.run, args);
          const again = await host.call(tools.start, args);
          for (const result of [first, again]) {
            assert.equal(result.body.error_code, 'PROVIDER_IMAGE_OUTCOME_UNCONFIRMED');
            assert.equal(result.body.dispatched, true);
            assert.notEqual(result.body.status, 'completed');
            assert.equal(Object.hasOwn(result.body, 'verdict'), false);
            assert.equal(Object.hasOwn(result.body, 'actual_model'), false);
            for (const raw of [content, 'candidate.png', 'synthetic-ocr-echo', 'iVBORw0K', context]) {
              assert.equal(result.wire.includes(raw), false);
            }
          }
          assert.equal(again.body.replayed, true);
          assert.equal(first.body.task_id, again.body.task_id);
          assert.equal(host.events.filter(id => id === first.body.task_id).length, 1);
        }
        assert.equal(fs.readFileSync(f.providerMarker, 'utf8').trim().split('\n').length, 2);
      } finally { await host.close(); }
    });

  test(`${kind} joins the real MCP schema and verified owner to native images, typed ACP, a private receipt and one dispatch`,
    { skip: !doWindows }, async t => {
      const f = configuredCase(t);
      const host = await client(kind, f.fixture);
      try {
        const context = f.makeContext(kind);
        const replacementContext = f.makeContext(kind, other);
        const request = (idempotencyKey, option, backend = 'Antigravity Claude', imageAttachments = [{ relativePath: 'candidate.png' }]) => ({
          context, cwd: f.allowedRoot, idempotencyKey, backend, imageAttachments, capability: 'text-only', permissionMode: 'read-only',
          acceptAntigravityUsage: true, acceptImageAttachments: true,
          ...(kind === 'pool' ? { prompt: `synthetic-private-prompt ${option}` } :
            { goal: `synthetic-private-prompt ${option}`, acceptance: 'Return a structured fixture verdict.' })
        });
        const safe = result => {
          for (const raw of [f.base, context, 'candidate.png', 'candidate.jpg', 'synthetic-private-prompt', 'synthetic-ocr-echo', 'iVBORw0K']) {
            assert.equal(result.wire.includes(raw) || result.wire.includes(JSON.stringify(raw).slice(1, -1)), false);
          }
          return result.body;
        };
        const approved = request('mixed-task', 'multi', 'Antigravity Claude', [{ relativePath: 'candidate.png' }, { relativePath: 'candidate.jpg' }]);
        const [finish, duplicate] = await Promise.all([host.call(tools.run, approved), host.call(tools.run, approved)]);
        const final = safe(finish), replay = safe(duplicate);
        assert.equal(final.status, 'completed');
        assert.equal(final.verdict, 'pass');
        assert.equal(final.actual_model, 'claude-opus-5-5');
        assert.equal(final.effort, 'high');
        assert.equal(final.attachments, 2);
        assert.equal(final.task_id, replay.task_id);
        assert.equal([final.replayed, replay.replayed].filter(Boolean).length, 1);
        assert.equal(host.events.length, 1);
        const readback = await host.call(tools.get, { context, idempotencyKey: 'mixed-task' });
        assert.equal(safe(readback).task_id, final.task_id);
        assert.equal((await host.call(tools.get, { context: replacementContext, idempotencyKey: 'mixed-task' })).code, 'PROVIDER_IMAGE_TASK_CONFLICT');
        assert.equal((await host.call(tools.run, request('mixed-task', 'different'))).code, 'PROVIDER_IMAGE_TASK_CONFLICT');
        assert.equal((await host.call(tools.run, { ...approved, cwd: f.outside, idempotencyKey: 'outside' })).code, 'PROVIDER_IMAGE_SCOPE_UNSUPPORTED');
        assert.equal((await host.call(tools.run, { ...approved, acceptImageAttachments: false, idempotencyKey: 'no-consent' })).code, 'PROVIDER_IMAGE_CONSENT_REQUIRED');
        const escape = safe(await host.call(tools.run, request('escape', 'single', 'Gemini', [{ relativePath: 'linked/foreign.png' }])));
        assert.equal(escape.error_code, 'PROVIDER_IMAGE_READ_REFUSED');
        assert.equal(escape.dispatched, false);
        assert.equal(host.events.length, 1);
        const single = safe(await host.call(tools.run, request('single', 'single', 'Gemini')));
        assert.equal(single.actual_model, 'gemini-4-hydrogen');
        assert.equal(single.attachments, 1);
        const disallowedTool = safe(await host.call(tools.run, request('tool', 'request-tool', 'Gemini')));
        assert.equal(disallowedTool.error_code, 'PROVIDER_ACP_SCOPE_DENIED');
        assert.equal(disallowedTool.dispatched, true);
        const hanging = request('cancelled', 'hold', 'Gemini');
        const start = safe(await host.call(tools.start, hanging));
        assert.equal(start.status, 'preparing');
        for (let iteration = 0; !host.events.includes(start.task_id) && iteration < 150; iteration++) await delay(20);
        assert.equal(host.events.filter(id => id === start.task_id).length, 1);
        const cancelled = safe(await host.call(tools.cancel, { context, idempotencyKey: 'cancelled' }));
        assert.equal(cancelled.status, 'cancelled');
        assert.equal(cancelled.error_code, 'PROVIDER_CANCELLED');
        assert.equal(cancelled.dispatched, true);
        const noRepeat = safe(await host.call(tools.run, hanging));
        assert.equal(noRepeat.task_id, cancelled.task_id);
        assert.equal(noRepeat.replayed, true);
        assert.equal(host.events.length, 4);
        // Only the test host receives the private fixture controls. Caller args cannot turn them on.
        assert.equal((await host.call(tools.run, { ...approved, isolationVerified: true })).body, null);
      } finally { await host.close(); }
    });

  test(`${kind} survives a killed host after actual ACP receipt without billing the same key twice`,
    { skip: !doWindows }, async t => {
      const f = configuredCase(t);
      const context = f.makeContext(kind);
      const request = { context, cwd: f.allowedRoot, idempotencyKey: 'durable-synthetic-key', backend: 'Gemini',
        imageAttachments: [{ relativePath: 'candidate.png' }], capability: 'text-only', permissionMode: 'read-only',
        acceptAntigravityUsage: true, acceptImageAttachments: true,
        ...(kind === 'pool' ? { prompt: 'synthetic-private-prompt hold' } :
          { goal: 'synthetic-private-prompt hold', acceptance: 'Local synthetic fixture only.' }) };
      const original = await client(kind, f.fixture);
      let first, lastProviderPid;
      try {
        first = (await original.call(tools.start, request)).body;
        for (let attempt = 0; !fs.existsSync(f.providerMarker) && attempt < 150; attempt++) await delay(20);
        const marker = JSON.parse(fs.readFileSync(f.providerMarker, 'utf8'));
        assert.equal(marker.received, true);
        lastProviderPid = marker.pid;
        assert.equal((await original.call(tools.get, { context, idempotencyKey: request.idempotencyKey })).body.status, 'running');
      } finally { await original.terminate(); }

      for (let attempt = 0; processExists(lastProviderPid) && attempt < 100; attempt++) await delay(20);
      assert.equal(processExists(lastProviderPid), false);

      const after = await client(kind, f.fixture);
      try {
        const replacement = f.makeContext(kind);
        const recovered = (await after.call(tools.get, { context: replacement, idempotencyKey: request.idempotencyKey })).body;
        assert.equal(recovered.task_id, first.task_id);
        assert.equal(recovered.admission_state, 'unknown');
        assert.equal(recovered.status, 'unknown_after_disconnect');
        for (const method of [tools.start, tools.run]) {
          const replayed = (await after.call(method, { ...request, context: replacement })).body;
          assert.equal(replayed.task_id, first.task_id);
          assert.equal(replayed.replayed, true);
          assert.equal(replayed.status, 'unknown_after_disconnect');
        }
        assert.equal((await after.call(tools.get, { context: f.makeContext(kind, other), idempotencyKey: request.idempotencyKey })).code,
          'PROVIDER_IMAGE_TASK_CONFLICT');
        const files = fs.readdirSync(f.stateDirectory, { recursive: true }).filter(name => name.endsWith('.json'));
        assert.equal(files.length, 1);
        const persisted = fs.readFileSync(path.join(f.stateDirectory, files[0]), 'utf8');
        assert.equal(JSON.parse(persisted).sent, true);
        for (const raw of [f.base, owner, rootId, context, request.idempotencyKey, 'candidate.png', 'synthetic-private-prompt', 'iVBORw0K']) {
          assert.equal(persisted.includes(raw) || persisted.includes(JSON.stringify(raw).slice(1, -1)), false);
        }
        assert.equal(after.events.length, 0);
        assert.equal(fs.readFileSync(f.providerMarker, 'utf8').trim().split('\n').length, 1);
      } finally { await after.close(); }
    });
}
