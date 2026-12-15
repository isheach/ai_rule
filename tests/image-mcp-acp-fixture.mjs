import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const sessionId = 'isolated-acp-test-session';
let model = 'gemini-4-hydrogen', effort = 'low', sent = 0;
const choices = () => [
  { id: 'model', name: 'Model', category: 'model', currentValue: model,
    options: ['gemini-4-hydrogen', 'claude-opus-5-5'].map(value => ({ value })) },
  { id: 'effort', name: 'Thinking Level', category: 'thought_level', currentValue: effort,
    options: [{ value: 'low' }, { value: 'high' }] }
];
const send = envelope => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...envelope }) + '\n');

createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ id, result });
  switch (method) {
    case 'initialize':
      assert.deepEqual(params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
      assert.equal(params.clientInfo.name, 'ai-rule-dsh');
      reply({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { close: {} } } });
      break;
    case 'session/new':
      assert.deepEqual(params.mcpServers, []);
      assert.equal(params.cwd, process.cwd());
      reply({ sessionId, configOptions: choices() });
      break;
    case 'session/set_config_option':
      if (params.configId === 'model') model = params.value;
      if (params.configId === 'effort') effort = params.value;
      reply({ configOptions: choices() });
      break;
    case 'session/prompt': {
      assert.equal(++sent, 1);
      assert.equal(params.sessionId, sessionId);
      const [text, first, second] = params.prompt;
      assert.equal(text.type, 'text');
      if (text.text.startsWith('Use generate_image exactly once')) {
        if(first) {
          assert.equal(first.type,'image');
          assert.ok(text.text.includes(JSON.stringify([process.cwd()+'\\reference-1.png'])));
          assert.deepEqual(fs.readFileSync('reference-1.png'),Buffer.from(first.data,'base64'));
        }
        fs.appendFileSync(process.argv[2],'generation\n');
        const name=text.text.endsWith('other-tool')?'run_command':'generate_image';
        const report=(sessionUpdate,status,extra={})=>send({method:'session/update',params:{sessionId,
          update:{sessionUpdate,status,toolCallId:'img',name,kind:'other',...extra}}});
        if (!text.text.endsWith('text-only')) {
          report('tool_call','in_progress',first ? {rawInput:{ImagePaths:['reference-1.png']}} : {});
          if (text.text.includes('test failed-')) {
            const detail=text.text.endsWith('tool') ? {rawOutput:{error:{code:429,message:'secret-private-name'}}} : {};
            report('tool_call_update','failed',detail);
            if (text.text.endsWith('double')) report('tool_call','in_progress');
            if (!text.text.endsWith('silent')) send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',
              content:{type:'text',text:'The reference file was missing (ENOENT), secret-private-name.'}}}});
            reply({stopReason:'end_turn'});
            break;
          }
          report('tool_call_update','completed');
        }
        send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',
          content:{type:'text',text:'Saved to a model-supplied path. Do not trust this statement.'}}}});
        reply({stopReason:'end_turn'});
        break;
      }
      const qa=text.text.startsWith('Answer the user’s question using only the attached images');
      const managed=qa||text.text.startsWith('Review only the supplied UI screenshots.');
      if (!managed) assert.match(text.text, /^synthetic-private-prompt /);
      assert.deepEqual(Object.keys(first).sort(), ['data', 'mimeType', 'type']);
      assert.equal(first.type, 'image');
      assert.equal(first.mimeType, 'image/png');
      const png = Buffer.from(first.data, 'base64');
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(png.includes('fixture-hidden-metadata'), false);
      assert.equal(png.readUInt32BE(16), 3);
      if (text.text.includes('multi')) {
        assert.equal(params.prompt.length, 3);
        assert.equal(second.type, 'image');
        assert.equal(second.mimeType, 'image/jpeg');
        assert.equal(Buffer.from(second.data, 'base64').subarray(0, 2).toString('hex'), 'ffd8');
      } else assert.equal(params.prompt.length, 2);
      fs.appendFileSync(process.argv[2], JSON.stringify({ received: true, pid: process.pid }) + '\n');
      if (text.text.includes('hold')) return;
      if (text.text.includes('request-tool')) {
        send({ id: 9999, method: 'session/request_permission', params: { sessionId } });
        return;
      }
      // The real ACP server may confirm both options and return a completed
      // answer + usage, without identifying the generator in the response.
      const absent = text.text.endsWith('missing-id') || managed;
      const wrong = text.text.endsWith('wrong-id') || text.text.includes('drift-case');
      if (managed && wrong) {
        send({method:'session/update',params:{sessionId,update:{sessionUpdate:'config_option_update',
          configOptions:[{id:'model',currentValue:'unknown-model'}]}}});
      }
      const echo = JSON.stringify({ verdict: 'pass', findings:[], model, ignored: [text.text, process.cwd(), first.data, 'synthetic-ocr-echo'] });
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk',
        ...(absent ? {} : { model: wrong ? 'gemini-4-hydrogen' : model }),
        content: { type: 'text', text: qa?'fixture visual answer':echo } } } });
      reply({ stopReason: 'end_turn', usage: { totalTokens: 12 } });
      break;
    }
    case 'session/close': reply({}); break;
    case 'session/cancel': process.exit(0); break;
    default:
      if (id === 9999) assert.equal(JSON.parse(line).result?.outcome?.outcome, 'cancelled');
  }
});
