import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAntigravityImage } from '../bridges/provider/antigravity-image-acp.mjs';

const fakeServer = String.raw`
  import { createInterface } from 'node:readline';
  const scenario = process.argv[2];
  if (scenario.startsWith('native-')) process.stderr.write('VERIFIED_APPCONTAINER_JOB_ONE_STRICT_SETTINGS\n');
  const sessionId = 'mock-visual-session';
  let model = 'gemini-4-neon', effort = 'high';
  let prompts = 0;
  let configAttempts = 0;
  const choices = () => [
    { id: 'model', name: 'Model', category: 'model', currentValue: model,
      options: [{ value: 'gemini-4-neon' }, ...(scenario === 'missing-model' ? [] : [{ value: 'claude-opus-5-5' }])] },
    { id: 'effort', name: 'Thinking Level', currentValue: effort, options: [{ value: 'low' }, { value: 'high' }] }
  ];
  const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
  createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line);
    const reply = result => send({ id: req.id, result });
    if (req.method === 'initialize') {
      if (req.params.clientCapabilities.fs.readTextFile || req.params.clientCapabilities.fs.writeTextFile || req.params.clientCapabilities.terminal) process.exit(3);
      if (req.params.clientInfo.name !== 'ai-rule-dsh') process.exit(4);
      reply({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: scenario !== 'no-image' }, sessionCapabilities: { close: {} } } });
    } else if (req.method === 'session/new') {
      if (req.params.mcpServers.length !== 0) process.exit(5);
      if (scenario === 'tool-first') {
        send({ id: 200, method: 'session/request_permission', params: { sessionId } });
        return;
      }
      reply({ sessionId, configOptions: scenario==='field-change' ? [] : choices() });
    } else if (req.method === 'session/set_config_option') {
      if (scenario==='cold-model' && req.params.configId==='model') {
        if (req.params.value!=='claude-opus-5-5' || configAttempts>1) process.exit(19);
        if (configAttempts++===0) {
          send({id:req.id,error:{code:-32602,message:'unknown model'}});
          return;
        }
      }
      if(scenario==='transient' && configAttempts++===0){
        send({id:req.id,error:{code:-32603,message:'temporarily unavailable'}});return;
      }
      if(scenario==='field-change' && req.params.configId==='thought_level'){
        send({id:req.id,error:{code:-32602,message:'Unknown option'}});return;
      }
      if(scenario==='bad-effort' && req.params.configId==='effort'){
        send({id:req.id,error:{code:-32602,message:'unsupported value'}});return;
      }
      if (scenario === 'server-rejects') {
        send({ id:req.id, error:{code:-32602,message:'unknown model'} });
        return;
      }
      if (req.params.configId === 'model') model = req.params.value;
      if (req.params.configId === 'effort') effort = req.params.value;
      if(scenario==='delayed' && req.params.configId==='model'){
        reply({});
        setTimeout(()=>send({method:'session/update',params:{sessionId,update:{sessionUpdate:'config_option_update',configOptions:choices()}}}),15);
      } else reply({ configOptions: ['partial','field-change'].includes(scenario)?choices().filter(x=>x.id===req.params.configId):choices() });
    } else if (req.method === 'session/prompt') {
      if (++prompts !== 1 || req.params.sessionId !== sessionId) process.exit(6);
      if (scenario === 'hang') return;
      if (scenario === 'native-incomplete') process.exit(19);
      if (scenario === 'tool-after') {
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call' } } });
        return;
      }
      const [prompt, first, second] = req.params.prompt;
      if (prompt.type !== 'text' || !prompt.text.startsWith('Read') || first.type !== 'image' || second.type !== 'image') process.exit(7);
      if (first.mimeType !== 'image/png' || second.mimeType !== 'image/jpeg' || 'path' in first || 'uri' in second) process.exit(8);
      const firstTest = Buffer.from(first.data, 'base64').toString();
      const secondTest = Buffer.from(second.data, 'base64').toString();
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: firstTest + ' ' + secondTest }, model } } });
      reply({ stopReason: 'end_turn' });
    } else if (req.method === 'session/close') {
      if(scenario==='native-after-answer') process.exit(19);
      if(scenario==='native-late-tool'){
        send({method:'session/update',params:{sessionId,update:{sessionUpdate:'tool_call'}}});
        return;
      }
      if(scenario==='native-slow-drain')setTimeout(()=>process.exit(0),1450);
      reply({});
    }
    else if (req.method === 'session/cancel') process.exit(0);
    else if (req.id === 200 && req.result?.outcome?.outcome !== 'cancelled') process.exit(9);
  });
`;

function fixture(t, scenario, opts = {}) {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const workspace = fs.mkdtempSync(path.join(tmp, 'dsh-acp-vision-test-'));
  t.after(() => {
    assert.equal(path.dirname(workspace), tmp);
    assert.match(path.basename(workspace), /^dsh-acp-vision-test-[a-z0-9]+$/i);
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const script = path.join(workspace, 'fake.mjs');
  fs.writeFileSync(script, fakeServer);
  const counts = { reads: 0, sent: 0, proof: 0 };
  const run = () => runAntigravityImage({ executable: process.execPath, args: [script, scenario], env: process.env,
    requireNativeWorker:scenario.startsWith('native-'),
    workspace, requestedModel: 'claude-opus-5-5-high', prompt: 'Read the fixture panels in order.',
    async verifyIsolation() { counts.proof++; return opts.strict !== false; },
    async readImages() {
      counts.reads++;
      return [{ mimeType: 'image/png', bytes: Buffer.from('alpha') }, { mimeType: 'image/jpeg', bytes: Buffer.from('beta') }];
    },
    onSend() { counts.sent++; }, timeoutMs: opts.timeoutMs ?? 3000 });
  return { counts, run };
}

test('ACP uses ordered explicit image blocks and confirms model, thinking level and returned-model evidence', async t => {
  const f = fixture(t, 'normal');
  const response = await f.run();
  assert.equal(response.answer, 'alpha beta');
  assert.equal(response.confirmedModel, 'claude-opus-5-5');
  assert.equal(response.confirmedEffort, 'high');
  assert.deepEqual(response.reportedModels, ['claude-opus-5-5']);
  assert.deepEqual(f.counts, { reads: 1, sent: 1, proof: 1 });
});

test('ACP submits a model even when absent from provider suggestions', async t => {
  const f=fixture(t,'missing-model');
  assert.equal((await f.run()).confirmedModel,'claude-opus-5-5');
  assert.deepEqual(f.counts,{reads:1,sent:1,proof:1});
});

test('partial selection deltas, field changes and transient setup never duplicate image transmission',async t=>{
  for(const scenario of ['partial','delayed','field-change','transient']){
    const f=fixture(t,scenario);
    assert.equal((await f.run()).confirmedModel,'claude-opus-5-5');
    assert.deepEqual(f.counts,{reads:1,sent:1,proof:1});
  }
  const f=fixture(t,'bad-effort');
  await assert.rejects(f.run,{code:'PROVIDER_EFFORT_UNAVAILABLE',imageStage:'set_effort',setupReason:'rpc_-32602'});
  assert.equal(f.counts.sent,0);
});

test('a verified end_turn survives a delayed or abnormal close, never a missing answer or late tool call', async t => {
  const slow=fixture(t,'native-slow-drain',{timeoutMs:6000});
  const complete=await slow.run();
  assert.equal(complete.answer,'alpha beta');
  assert.equal(complete.closeWarning,undefined);
  const late=fixture(t,'native-after-answer');
  const answer=await late.run();
  assert.equal(answer.answer,'alpha beta');
  assert.equal(answer.closeWarning,'exit_19');
  const incomplete=fixture(t,'native-incomplete');
  await assert.rejects(incomplete.run,{code:'PROVIDER_ACP_STOP_UNCONFIRMED',setupReason:'PROVIDER_ACP_DISCONNECTED'});
  const blocked=fixture(t,'native-late-tool');
  await assert.rejects(blocked.run,{code:'PROVIDER_ACP_SCOPE_DENIED'});
  for(const trial of [slow,late,incomplete,blocked])assert.equal(trial.counts.sent,1);
});

test('a cold ACP model rejection retries only the exact setting and sends one prompt', async t => {
  const cold=fixture(t,'cold-model',{timeoutMs:6000});
  const answer=await cold.run();
  assert.equal(answer.confirmedModel,'claude-opus-5-5');
  assert.deepEqual(cold.counts,{reads:1,sent:1,proof:1});
  const cancelled=fixture(t,'cold-model',{timeoutMs:500});
  await assert.rejects(cancelled.run);
  assert.deepEqual(cancelled.counts,{reads:0,sent:0,proof:0});
});

test('unsupported, unavailable, unverified and tool-requesting sessions fail before reading files', async t => {
  for (const [scenario, code, opts] of [
    ['no-image', 'PROVIDER_IMAGE_UNSUPPORTED'], ['server-rejects', 'PROVIDER_MODEL_UNAVAILABLE'],
    ['tool-first', 'PROVIDER_ACP_SCOPE_DENIED'], ['normal', 'PROVIDER_IMAGE_PROFILE_UNVERIFIED', { strict: false }]
  ]) {
    const f = fixture(t, scenario, opts);
    await assert.rejects(f.run, { code, admission_state: 'not_accepted' });
    assert.equal(f.counts.reads, 0);
    assert.equal(f.counts.sent, 0);
  }
});

test('an in-flight tool request and a timeout are terminal no-replay errors', async t => {
  const fixtureTool = fixture(t, 'tool-after');
  await assert.rejects(fixtureTool.run, { code: 'PROVIDER_ACP_SCOPE_DENIED', admission_state: 'accepted' });
  assert.equal(fixtureTool.counts.sent, 1);
  const fixtureHang = fixture(t, 'hang', { timeoutMs: 650 });
  await assert.rejects(fixtureHang.run, { code: 'PROVIDER_TIMEOUT', admission_state: 'accepted' });
  assert.equal(fixtureHang.counts.sent, 1);
});
