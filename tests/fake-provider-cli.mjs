#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const binary = path.basename(process.argv[1]);
const gemini = binary === 'agy';
const installed = path.dirname(process.argv[1]);
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const argument = flag => args[args.indexOf(flag) + 1];
const approvalEvent = (session, tool, input) => ({ session_id: session, cwd: process.cwd(), hook_event_name: 'PreToolUse',
  tool_name: tool, tool_input: input });

fs.appendFileSync(path.join(installed, `${binary}.calls`), JSON.stringify(args) + '\n');
if (args.includes('--version')) {
  process.stdout.write(gemini ? (fs.existsSync(path.join(installed, 'agy.strict')) ? '1.5.21\n' : '1.5.14\n') : '2.1.314 (Claude Code)\n');
  process.exit(0);
}

const sessionFlag = gemini ? '--conversation' : '--resume';
const resume = args.includes(sessionFlag);
const session = resume ? argument(sessionFlag) : randomUUID();
const model = args.includes('--model') ? argument('--model') : 'claude-sonnet-fixture';
const mode = argument(gemini ? '--mode' : '--permission-mode');
const strict = gemini && args.includes('--settings') && JSON.parse(argument('--settings')).toolPermission === 'strict';
const agent = gemini ? argument('--agent') : null;
const files = ['read_file', 'list_dir', 'grep_search'];
const scopes = { 'ai-rule-worker-text': ['ask_question'], 'ai-rule-worker-read': files,
  'ai-rule-worker-write': [...files, 'write_file', 'edit_file'] };
const tools = gemini ? scopes[agent] : argument('--tools').split(',').filter(Boolean);
if (gemini) {
  if (model === 'gemini-fixture-rejected') {
    process.stderr.write('Unknown model: ' + model + '\n');
    process.exit(2);
  }
  if (model === 'gemini-fixture-wrong-profile') tools.push('invoke_subagent');
  emit({ event: 'init', conversation_id: session, init: { cwd: process.cwd(), agent, model, tools, permission_mode: strict ? 'strict' : 'request-review' } });
}

const read = fs.readFileSync(0, 'utf8');
if (gemini && model === 'gemini-fixture-wrong-profile' && read) {
  fs.writeFileSync(path.join(process.cwd(), 'incorrectly-forwarded-prompt.txt'), read);
}
const prompt = gemini ? JSON.parse(read).message.content : read;
const turnName = prompt.split('\n')[0];

if (turnName === 'fixture:unauthenticated') {
  process.stderr.write('authentication required API_KEY=do-not-publish-fixture\n');
  process.exit(1);
}
if (turnName === 'fixture:malformed') process.stdout.write('{truncated\n');
if (!gemini) emit({ type: 'system', subtype: 'init', session_id: session, cwd: process.cwd(), model, tools, mcp_servers: [], permissionMode: mode });

if (turnName === 'fixture:hold') {
  if (strict) {
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(`${model}.release`)) {
      if (Date.now() >= deadline) process.exit(3);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  } else await new Promise(resolve => setTimeout(resolve, 30_000));
}
if (turnName === 'fixture:disconnect') process.exit(0);

let permissionDenials = [];
if (turnName === 'fixture:write') {
  const target = path.join(process.cwd(), 'worker-output.txt');
  const content = 'workspace write from the synthetic provider process\n';
  if (gemini && mode === 'accept-edits' && tools.includes('write_file')) {
    fs.writeFileSync(target, content);
    emit({ event: 'step_update', step_update: { conversation_id: session, state: 'DONE', step_type: 'tool', tool_name: 'write_file',
      tool_info: { name: 'write_file', parameters: { Path: target }, output: 'created' } } });
  } else if (!gemini && mode === 'acceptEdits' && tools.includes('Write')) {
    const settings = JSON.parse(argument('--settings'));
    const hook = settings.hooks?.PreToolUse?.[0]?.hooks?.[0];
    const input = { file_path: target, content };
    if (hook) {
      const process = spawnSync(hook.command, hook.args, { input: JSON.stringify(approvalEvent(session, 'Write', input)), encoding: 'utf8' });
      if (process.status !== 0 || JSON.parse(process.stdout).hookSpecificOutput?.permissionDecision === 'deny') {
        permissionDenials.push({ tool_name: 'Write', tool_input: input });
      }
    }
    if (!permissionDenials.length) fs.writeFileSync(target, content);
    emit({ type: 'assistant', session_id: session, message: { model, content: [{ type: 'tool_use', name: 'Write', input }] } });
  }
}
if (turnName === 'fixture:command' && !gemini && tools.includes('Bash')) {
  const hook = JSON.parse(argument('--settings')).hooks.PreToolUse[0].hooks[0];
  const command = prompt.split('\n')[1];
  const input = { command };
  const verdict = spawnSync(hook.command, hook.args, { input: JSON.stringify(approvalEvent(session, 'Bash', input)), encoding: 'utf8' });
  if (verdict.status !== 0 || JSON.parse(verdict.stdout).hookSpecificOutput?.permissionDecision !== 'allow') {
    permissionDenials.push({ tool_name: 'Bash', tool_input: input });
  } else {
    fs.writeFileSync(path.join(process.cwd(), 'approved-command.txt'), command);
  }
  emit({ type: 'assistant', session_id: session, message: { model, content: [{ type: 'tool_use', name: 'Bash', input }] } });
}
if (turnName === 'fixture:denied') {
  if (gemini) process.stderr.write('[agy] tool approval required for write_file\n');
  else permissionDenials = [{ tool_name: 'Write', tool_input: { content: 'must not be persisted' } }];
}

const answer = turnName === 'fixture:redaction' ? `API_KEY=do-not-publish-fixture; escaped=${Object.hasOwn(process.env, 'FIXTURE_ACCESS_TOKEN')}` : `fixture ${turnName}`;
if (gemini) {
  emit({ event: 'result', result: { status: 'SUCCESS', response: answer, conversation_id: session,
    num_turns: resume ? 2 : 1, duration_seconds: resume ? 1.75 : 0.75,
    usage: { input_tokens: resume ? 15 : 8, output_tokens: resume ? 5 : 2, cache_read_tokens: resume ? 10 : 1 } } });
} else {
  emit({ type: 'result', subtype: 'success', is_error: false, session_id: session, duration_ms: 200,
    result: answer, permission_denials: permissionDenials, usage: { input_tokens: 8, output_tokens: 2 },
    total_cost_usd: resume ? 0.03 : 0.01 });
  emit({ type: 'system', subtype: 'notification', message: 'The notification follows the result.' });
}
