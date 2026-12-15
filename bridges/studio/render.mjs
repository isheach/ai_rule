// Disposable headless Chrome bound only to loopback. No access to the user's
// project access, persistent cookies, extensions or native host bindings.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {inflateSync} from 'node:zlib';

const fail=code=>Object.assign(Error(code),{code});
export const browser=()=>[
  ...['ProgramFiles','ProgramFiles(x86)','LOCALAPPDATA'].flatMap(k=>process.env[k]?
    ['Google/Chrome/Application/chrome.exe','Microsoft/Edge/Application/msedge.exe'].map(s=>path.join(process.env[k],s)):[]),
  '/usr/bin/chromium','/usr/bin/google-chrome'].find(x=>fs.existsSync(x));

export function bitmapStats(bytes) {
  if(bytes.readUInt32BE(0)!==0x89504e47 || bytes[24]!==8 || ![2,6].includes(bytes[25]) || bytes[28]!==0)throw fail('PNG_UNSUPPORTED');
  const w=bytes.readUInt32BE(16), h=bytes.readUInt32BE(20), step=bytes[25]===6?4:3;
  if(!w||!h||w*h>10000000)throw fail('PNG_LIMIT');
  const blocks=[];
  for(let p=8;p+12<=bytes.length;){
    const n=bytes.readUInt32BE(p);
    if(bytes.toString('ascii',p+4,p+8)==='IDAT')blocks.push(bytes.subarray(p+8,p+8+n));
    p+=n+12;
  }
  const stride=w*step,raw=inflateSync(Buffer.concat(blocks),{maxOutputLength:(stride+1)*h});
  if(raw.length!==(stride+1)*h)throw fail('PNG_INVALID');
  const ref=[],last=Buffer.alloc(stride);
  let varied=0,i=0;
  for(let y=0;y<h;y++){
    const method=raw[i++];if(method>4)throw fail('PNG_INVALID');
    let delta=0;
    const prev=Buffer.from(last);
    for(let x=0;x<stride;x++){
      const a=x>=step?last[x-step]:0,b=prev[x],c=x>=step?prev[x-step]:0;
      const p=a+b-c,da=Math.abs(p-a),db=Math.abs(p-b),dc=Math.abs(p-c);
      const pred=method===0?0:method===1?a:method===2?b:method===3?(a+b)>>1:da<=db&&da<=dc?a:db<=dc?b:c;
      const value=last[x]=(raw[i++]+pred)&255;
      if(!y&&x<step)ref.push(value);
      delta+=Math.abs(value-ref[x%step]);
      if((x+1)%step===0){if(delta>12)varied++;delta=0;}
    }
  }
  return {width:w,height:h,blank:varied<Math.max(2,w*h/10000),distinct_pixels:varied};
}

function inspector(fonts){
  const box=e=>e.getBoundingClientRect();
  const controls=[...document.querySelectorAll('button,input,select,textarea,a,[role=button],[data-dsh-control]')].filter(e=>box(e).width&&box(e).height).slice(0,150);
  const clipped=[...document.querySelectorAll('body *')].slice(0,2500).filter(el=>{
    const cs=getComputedStyle(el);
    return ((['clip','hidden'].includes(cs.overflowX)&&el.scrollWidth>el.clientWidth+1)||
      (['clip','hidden'].includes(cs.overflowY)&&el.scrollHeight>el.clientHeight+1))&&el.clientWidth>0;
  }).length;
  let outside=0,covered=0;
  for(const el of controls){
    const b=box(el);if(b.left<0||b.top<0||b.right>innerWidth+1||b.bottom>innerHeight+1)outside++;
    else if(!el.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)))covered++;
  }
  const ctx=document.createElement('canvas').getContext('2d');
  const absent=fonts.filter(font=>{
    const measure=f=>{ctx.font='48px '+f;return ctx.measureText('MgW?字体预览123').width;};
    return ['serif','monospace'].every(f=>measure('"'+font+'",'+f)===measure(f));
  });
  return {missing_images:[...document.images].filter(e=>!e.complete||!e.naturalWidth).length,missing_fonts:absent,
    failed_fonts:[...document.fonts].filter(x=>x.status==='error').length,truncated:clipped,outside,covered,
    viewport_overflow:document.documentElement.scrollWidth>innerWidth+1||document.documentElement.scrollHeight>innerHeight+1,controls:controls.length};
}
export async function render({source,format,width,height,fonts=[],interactions=[],assets=[],signal}){
  const exe=browser();if(!exe)throw fail('RENDERER_UNAVAILABLE');
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-art-'));
  const stop=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(35000)]);
  const child=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--disable-component-update','--disable-extensions',
    '--no-first-run','--no-default-browser-check','--disable-gpu','--disable-breakpad','--host-resolver-rules=MAP * ~NOTFOUND',
    '--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+temp,'about:blank'],{windowsHide:true,stdio:process.env.DSH_TEST_RENDER?['ignore','ignore','inherit']:'ignore',cwd:temp});
  const ended=once(child,'close').catch(()=>[]);
  let ws,seq=0,sessionId,scriptErrors=0,blocked=0;
  const pending=new Map();
  const rejectAll=event=>{if(process.env.DSH_TEST_RENDER)console.error('close',event?.code,event?.reason,event?.error?.message,child.exitCode,seq);for(const r of pending.values())r.reject(fail(stop.aborted?'RENDER_STOPPED':'BROWSER_CLOSED'));pending.clear();};
  const send=(method,params={},session=sessionId)=>new Promise((resolve,reject)=>{
    if(stop.aborted||child.exitCode!==null||ws?.readyState!==1)return reject(fail('RENDER_STOPPED'));
    const id=++seq;pending.set(id,{resolve,reject});
    ws.send(JSON.stringify({id,method,params,...(session?{sessionId:session}:{})}));
  });
  stop.addEventListener('abort',rejectAll,{once:true});ended.then(rejectAll);
  try {
    const portFile=path.join(temp,'DevToolsActivePort');
    while(!fs.existsSync(portFile)){
      if(child.exitCode!==null||!child.pid)throw fail('BROWSER_CLOSED');
      await delay(50,undefined,{signal:stop});
    }
    const [port,suffix]=fs.readFileSync(portFile,'utf8').split(/\r?\n/);
    if(!/^\d{1,5}$/.test(port)||!/^\/devtools\/browser\/[\da-f-]+$/i.test(suffix))throw fail('BROWSER_START_FAILED');
    ws=new WebSocket('ws://127.0.0.1:'+port+suffix);
    ws.addEventListener('error',rejectAll);
    ws.addEventListener('close',rejectAll);
    ws.addEventListener('message',e=>{
      let msg;try{msg=JSON.parse(e.data);}catch{rejectAll();return;}
      if(msg.method==='Runtime.exceptionThrown')scriptErrors++;
      if(msg.method==='Log.entryAdded'&&msg.params.entry?.source==='security')blocked++;
      const item=pending.get(msg.id);
      if(item){pending.delete(msg.id);if(msg.error)item.reject(fail('BROWSER_PROTOCOL_ERROR'));else item.resolve(msg.result);}
    });
    await once(ws,'open',{signal:stop});
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});
    ({sessionId}=await send('Target.attachToTarget',{targetId,flatten:true}));
    await Promise.all([send('Page.enable'),send('Runtime.enable'),send('Log.enable'),send('Network.enable'),
      send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false}),
      send('Browser.setDownloadBehavior',{behavior:'deny'},null)]);
    await send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
    await send('Network.setBlockedURLs',{urls:['http:*','https:*','file:*','ftp:*','ws:*','wss:*']});
    await send('Page.addScriptToEvaluateOnNewDocument',{source:"for(const prop of ['open','RTCPeerConnection','webkitRTCPeerConnection','WebTransport','Worker','SharedWorker','showOpenFilePicker','showSaveFilePicker']){try{Object.defineProperty(window,prop,{value:undefined,configurable:false})}catch{}}"});
    await send('Page.navigate',{url:'data:text/html;charset=utf-8,%3Ctitle%3EDSH%3C%2Ftitle%3E'});
    await delay(160,undefined,{signal:stop});
    const {frameTree}=await send('Page.getFrameTree');
    await send('Page.setBypassCSP',{enabled:false});
    const csp="default-src 'none'; img-src data:; font-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src 'none'; connect-src 'none'; object-src 'none'; worker-src 'none'";
    const markup=assets.reduce((s,asset,i)=>s.replaceAll('dsh-asset:'+i,asset),source);
    const doc='<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="'+csp+'"><style>html,body{margin:0;width:100%;height:100%}body>svg:only-child{display:block;width:100%;height:100%}</style>'+markup;
    // A data: top-level document has an opaque origin. All markup is
    // installed after CSP, with downloads disabled and requests blocked.
    await send('Page.setDocumentContent',{frameId:frameTree.frame.id,html:doc});
    const frame=frameTree.frame;
    const {executionContextId:contextId}=await send('Page.createIsolatedWorld',{frameId:frame.id,worldName:'dsh-inspection'});
    const evaluate=async expression=>{
      const r=await send('Runtime.evaluate',{expression,contextId,returnByValue:true,awaitPromise:true,timeout:3000});
      if(r.exceptionDetails)throw fail('INSPECTION_FAILED');return r.result.value;
    };
    await evaluate('document.fonts.ready.then(()=>true)');
    await delay(150,undefined,{signal:stop});
    const capture=async()=>Buffer.from((await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false})).data,'base64');
    const bytes=await capture();
    const stats=bitmapStats(bytes);
    const checks=await evaluate('('+inspector.toString()+')('+JSON.stringify(fonts)+')');
    const clicks=[];
    for(const spec of interactions){
      const pos=await evaluate('(()=>{const e=document.querySelector('+JSON.stringify(spec.selector)+');if(!e)return null;const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:null})()');
      if(!pos){clicks.push({found:false,passed:false});continue;}
      const matches=()=>evaluate('document.body.innerText.includes('+JSON.stringify(spec.expectText)+')');
      const before=await matches();
      for(const type of ['mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{type,...pos,button:'left',clickCount:1});
      await delay(130,undefined,{signal:stop});
      clicks.push({found:true,passed:!before&&!!await matches()});
    }
    const ok=!stats.blank&&!checks.missing_images&&!checks.missing_fonts.length&&!checks.failed_fonts&&!checks.truncated&&!checks.covered&&!checks.outside&&!checks.viewport_overflow&&!scriptErrors&&!blocked&&clicks.every(c=>c.passed);
    return {bytes,checks:{...stats,...checks,script_errors:scriptErrors,blocked_requests:blocked,clicks,ok,engine:path.basename(exe),format}};
  }finally{
    stop.removeEventListener('abort',rejectAll);
    if(ws?.readyState===1){ws.send(JSON.stringify({id:++seq,method:'Browser.close'}));ws.close();}
    if(!await Promise.race([ended,delay(1300,null,{ref:false})]))child.kill();
    await Promise.race([ended,delay(2000,null,{ref:false})]);
    if(path.dirname(temp)===os.tmpdir()&&path.basename(temp).startsWith('dsh-art-'))fs.rmSync(temp,{recursive:true,force:true,maxRetries:6,retryDelay:120});
  }
}