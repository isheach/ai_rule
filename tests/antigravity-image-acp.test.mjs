import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAntigravityImage } from '../bridges/provider/antigravity-image-acp.mjs';

const fakeServer = String.raw`
  import { createInterface } from 'node:readline';
  const scenario = process.argv[2];
  const sessionId = 'mock-visual-session';
  let model = 'gemini-4-neon', effort = 'high';
  let prompts = 0;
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
      reply({ sessionId, configOptions: choices() });
    } else if (req.method === 'session/set_config_option') {
      if (req.params.configId === 'model') model = req.params.value;
      if (req.params.configId === 'effort') effort = req.params.value;
      reply({ configOptions: choices() });
    } else if (req.method === 'session/prompt') {
      if (++prompts !== 1 || req.params.sessionId !== sessionId) process.exit(6);
      if (scenario === 'hang') return;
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
    } else if (req.method === 'session/close') reply({});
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

test('unsupported, unavailable, unverified and tool-requesting sessions fail before reading files', async t => {
  for (const [scenario, code, opts] of [
    ['no-image', 'PROVIDER_IMAGE_UNSUPPORTED'], ['missing-model', 'PROVIDER_MODEL_UNAVAILABLE'],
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
