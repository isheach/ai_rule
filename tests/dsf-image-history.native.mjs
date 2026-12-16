// Offline acceptance with the installed harness. No real account, broker, project or provider is used.
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { prepareDsfChat } from '../bridges/runtime/dsf-chat.mjs';

const entry = process.argv[2];
assert.ok(path.isAbsolute(entry) && fs.existsSync(entry));
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-offline-image-'));
const home = path.join(sandbox, 'home'), cwd = path.join(sandbox, 'project');
fs.mkdirSync(home); fs.mkdirSync(cwd);
const patch = fs.readFileSync(new URL('../bridges/runtime/dsh.patch.yml', import.meta.url),'utf8');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
for (let i=0;i<4;i++) fs.writeFileSync(path.join(cwd,'sample'+i+'.png'),png);
const events=[];
let phase='old';
const server = http.createServer(async (req,res) => {
  try {
    const chunks = [];
    for await(const chunk of req) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));
    const prepared=prepareDsfChat(body);
    const event={phase,hasTool:body.tools?.some(tool=>tool.function?.name==='read_image')??false,
      rawImages:body.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(p=>p.type==='image_url').length,
      omitted:prepared.omitted,blocked:prepared.code,projectedBytesPresent:JSON.stringify(prepared.body??{}).includes('base64,')};
    events.push(event);
    if(phase==='old' && events.length>1){
      res.writeHead(400,{'content-type':'application/json'});
      res.end(JSON.stringify({error:{message:'offline, unsupported content',type:'managed_inference'}}));
      return;
    }
    const delta=phase==='old'?{role:'assistant',content:null,tool_calls:Array.from({length:4},(_,i)=>({
      index:i,id:'call_'+i,type:'function',function:{name:'read_image',arguments:JSON.stringify({file_path:'sample'+i+'.png'})}
    }))}:{role:'assistant',content:'OFFLINE_REPLAY_OK'};
    res.writeHead(200,{'content-type':'text/event-stream'});
    const frame=(data,stop=null)=>res.write('data: '+JSON.stringify({id:'synthetic',created:Math.floor(Date.now()/1000),model:body.model,
      object:'chat.completion.chunk',choices:[{index:0,delta:data,finish_reason:stop}],...(stop?{usage:{prompt_tokens:120,completion_tokens:10,total_tokens:130}}:{})})+'\n\n');
    frame(delta);frame({},phase==='old'?'tool_calls':'stop');res.end('data: [DONE]\n\n');
  }catch(e){res.destroy();throw e;}
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
async function turn(session) {
  const patchPath=path.join(sandbox,phase+'.yml');
  fs.writeFileSync(patchPath,session?patch:patch);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(Path|SystemRoot|TEMP|TMP|WINDIR|PATHEXT|COMSPEC)$/i.test(key)));
  Object.assign(env,{DSH_HOME:home,HOME:sandbox,USERPROFILE:sandbox,DSH_TELEMETRY_DISABLED:'1',OPENCODE_GO_API_KEY:'local-placeholder',
    AI_RULE_DSH_PROXY_URL:'http://127.0.0.1:'+server.address().port+'/inference/v1',AI_RULE_DSH_PROXY_CAPABILITY:'local-placeholder'});
  const child=spawn(process.execPath,[entry,'--patch',patchPath,'--profile','headless','--permission-mode','read-only','--approval-policy','never','--json',
    ...(session?['--session-id',session]:[]),'-'],{cwd,env,windowsHide:true,timeout:40000});
  let out='',err='';
  child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>err+=b);
  child.stdin.on('error',()=>{});child.stdin.end(session?'Continue with text only.':'Read the four fixture images.');
  const [code]=await once(child,'close');
  console.log({phase,code,events:events.filter(e=>e.phase===phase),ok:out.includes('OFFLINE_REPLAY_OK')});
  if(!events.some(e=>e.phase===phase))console.log(err.slice(-550),out.slice(-350));
  if(session)assert.ok(code===0&&out.includes('OFFLINE_REPLAY_OK'));
}
try{
  await turn();
  assert.ok(events[0]?.hasTool && events[1]?.rawImages===4 && events[1].omitted===0 && events[1].projectedBytesPresent);
  const id=fs.readdirSync(path.join(home,'sessions'),{recursive:true}).map(f=>path.basename(f)).find(n=>/^session-[a-f0-9-]+$/.test(n));
  assert.ok(id);
  phase='restored';
  await turn(id);
  const last=events.at(-1);
  assert.ok(events.length===3 && last.hasTool && last.omitted===4 && !last.projectedBytesPresent && !last.blocked);
} finally {
  server.close();server.closeAllConnections();
  if(path.dirname(sandbox)===os.tmpdir()&&path.basename(sandbox).startsWith('dsh-offline-image-'))fs.rmSync(sandbox,{recursive:true,force:true});
}
