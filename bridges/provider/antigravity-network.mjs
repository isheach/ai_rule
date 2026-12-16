import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

export function isAntigravityProxy(value) {
  const port = typeof value === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(value)?.[1];
  return Boolean(port && Number(port) <= 65535);
}

// Resolve only when an Antigravity client starts. Never touch system proxy,
// OpenCode routing, or a submitted operation. No task data reaches the probe.
export function chooseWindowsVpn({tunnelReady, proxyEnabled, localPort, ownedByV2rayN}={}) {
  if(tunnelReady===true)return undefined;
  const local='http://127.0.0.1:'+localPort;
  if(proxyEnabled===true && ownedByV2rayN===true && Number.isSafeInteger(localPort) && isAntigravityProxy(local))return local;
  throw Object.assign(Error('No active supported VPN or enabled v2rayN listener. No request was sent.'),
    {code:'PROVIDER_IMAGE_NETWORK_UNAVAILABLE',admission_state:'not_accepted'});
}

let recent;
export function googleProxy(config={}) {
  if(!config.followWindowsVpn)return config.proxy;
  if(recent && Date.now()>=recent.time && Date.now()-recent.time<3000)return recent.proxy;
  let state;
  try {
    const exe=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const probe=fileURLToPath(new URL('./windows/GoogleRoute.ps1',import.meta.url));
    state=JSON.parse(execFileSync(exe,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',probe],
      {encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:8500,windowsHide:true,maxBuffer:2048}));
  } catch { return chooseWindowsVpn(); }
  const proxy=chooseWindowsVpn(state);
  recent={time:Date.now(),proxy};
  return proxy;
}

export function antigravityEnvironment(env, proxy) {
  if (proxy === undefined) return env;
  if (!isAntigravityProxy(proxy)) throw Error('Use the approved local HTTP proxy at 127.0.0.1.');
  return { ...env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1,127.0.0.2,127.0.0.0/8,::1,[::1]' };
}
