#!/usr/bin/env node
// Compatibility for open Codex chats with a cached tool list. No caller-supplied
// thread id, provider URL or arbitrary program. Never put prompts on argv.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { loadPoolConfig } from '../pool/service.mjs';
import { loadSolConfig } from '../sol/config.mjs';
import { issueContext } from '../pool/context.mjs';
import { isDsfAttachment, nativeFileTask, isAntigravityGeneration, validateImageRequest } from './image-admission.mjs';

const abort=()=>{throw Error('invalid');};
async function run() {
  const [entry,action,flag,filename,...rest]=process.argv.slice(2);
  if(!['pool','sol'].includes(entry)||!['status','start','run','get','wait','cancel'].includes(action)||
      flag!=='--config'||!path.isAbsolute(filename??'')||rest.length)abort();
  const pool=entry==='pool',cfg=pool?loadPoolConfig(filename):loadSolConfig(filename).contextConfig;
  const req=await (async()=>{
    if(action==='status')return {};
    let s='';process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {s+=chunk;if(Buffer.byteLength(s)>128000)abort();}
    const args=JSON.parse(s.replace(/^\uFEFF/,''));
    if(!args||Array.isArray(args)||typeof args!=='object'||Object.hasOwn(args,'context'))abort();
    if(['start','run'].includes(action) && !(pool && (isDsfAttachment(args)||nativeFileTask(args))) && !validateImageRequest(args))abort();
    return args;
  })();
  req.context=issueContext({config:cfg,purpose:pool?'dsh-root-pool':'sol-coordinator'}).context_ref;
  const name=action==='status'?'get_image_review_status':action+(pool?'_pool_task':'_sol_coordination');
  const server=fileURLToPath(new URL('../'+entry+'/server.mjs',import.meta.url));
  // Only a dedicated image-generation request uses the inherited workspace grant.
  const render=pool && ['start','run'].includes(action) && (isAntigravityGeneration(req) || ((isDsfAttachment(req)||nativeFileTask(req)) && (req.permissionMode==='workspace-write'||req.capability==='workspace-write')));
  const child=spawn(process.execPath,[server,'--config',filename,...(pool&&!render?['--read-only']:[])],{windowsHide:true,stdio:['pipe','pipe','ignore']});
  const closed=once(child,'close').catch(()=>{});child.stdin.on('error',()=>{});
  let pending,seq=0;
  const lines=createInterface({input:child.stdout});
  lines.on('line',line=>{try{const v=JSON.parse(line);if(pending?.id===v.id)pending.done(v.result);}catch{}});
  const rpc=(method,params)=>new Promise((resolve,reject)=>{
    const id=++seq;
    const timer=setTimeout(()=>reject(Error()),method==='initialize'?14000:action==='run'?630000:180000);
    pending={id,done:value=>{clearTimeout(timer);resolve(value);}};
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
  });
  try {
    const init=await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'dsh-vision-cli',version:'1.0'}});
    if(!init?.capabilities?.tools)abort();
    const result=await rpc('tools/call',{name,arguments:req});
    if(!result)abort();
    const code=result.structuredContent?.error?.code??result.structuredContent?.error_code;
    if(result.isError&&code&&!result.structuredContent?.task_id){console.log(JSON.stringify({error_code:/^[A-Z0-9_]{1,80}$/.test(code)?code:'IMAGE_FAILED'}));process.exitCode=1;return;}
    const item=JSON.parse(result.content[0].text);
    if(action!=='status' && !(pool && (item.dsf_id||item.tool_policy==='native'||item.cli_version) && item.task_id) && !(typeof item.attachments==='number'&&Object.hasOwn(item,'dispatched')))abort();
    console.log(JSON.stringify(item));
    if(item.error_code)process.exitCode=1;
  }finally{child.stdin.end();const kill=setTimeout(()=>child.kill(),3000);await closed;clearTimeout(kill);}
}
run().catch(()=>{console.log(JSON.stringify({error_code:'IMAGE_CLIENT_UNCONFIRMED',automatic_retry:false}));process.exitCode=1;});
