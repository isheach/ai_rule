import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function installedBroker() {
  const programs = process.env.ProgramW6432 || process.env.ProgramFiles;
  if (process.platform !== 'win32' || !programs || !path.isAbsolute(programs)) return null;
  const file = path.join(programs, 'AiRuleSolBroker', 'SolBroker.exe');
  return fs.existsSync(file) ? file : null;
}

export function openCodeBroker(executable = installedBroker()) {
  const call = (op, protocol, fields, signal) => {
    if (!executable) return Promise.reject(Error('Windows credential broker unavailable.'));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(SystemRoot|WINDIR|SystemDrive)$/i.test(name)));
    return new Promise((resolve, reject) => {
      const child = execFile(executable, ['client'], { cwd: path.dirname(executable), env, windowsHide: true, shell: false, signal,
        encoding: 'utf8', maxBuffer: op === 'infer' ? 24 * 1024 * 1024 : 65536 }, (error, stdout) => {
        if (error) return reject(Error('Credential broker connection failed.'));
        try { resolve(JSON.parse(stdout)); } catch { reject(Error('Invalid broker response.')); }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify({ op: `opencode_go.${op}`, protocol, ...fields }));
    });
  };
  return {
    async ready() {
      if (!executable) return false;
      const result = await call('status', 'opencode-go-credential', {}, AbortSignal.timeout(12000));
      return result.ok === true && result.body?.ready === true && result.body.provider === 'opencode-go'
        && result.body.credential_provisioning === true && result.body.inference_protocol === 'openai-chat-completions';
    },
    async status(fields, signal) {
      const result = await call('status', 'opencode-go-credential', fields, signal);
      if (result.ok !== true) return result;
      if (result.body?.credential_ref !== fields.credential_ref || result.body?.version !== fields.version) return { ok: false, status: 502 };
      return result.body.ready === true ? { ok: true, status: 200 } : { ok: false, status: 404 };
    },
    async provision(fields, signal) {
      const response = await call('provision', 'opencode-go-credential', fields, signal);
      return response.ok ? { ok: true, status: response.status, credential_ref: response.body?.credential_ref, version: response.body?.version } : response;
    },
    async usage(fields, signal) {
      const response = await call('usage', 'opencode-go-usage', fields, signal);
      return response.ok ? { ok: true, status: response.status, usage: response.body?.usage } : response;
    },
    infer: ({ protocol, ...fields }, signal) => call('infer', protocol, fields, signal)
  };
}
