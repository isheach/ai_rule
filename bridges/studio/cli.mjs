#!/usr/bin/env node
import {loadPoolConfig} from '../pool/service.mjs';
import {issueContext,resolveContext} from '../pool/context.mjs';
import {identityFor,RuntimeClient} from '../runtime/client.mjs';
import {studioActions} from './plan.mjs';
import path from 'node:path';

try {
  const [action,flag,configPath,...extra]=process.argv.slice(2);
  if(!studioActions.includes(action)||flag!=='--config'||!path.isAbsolute(configPath)||extra.length)throw Error();
  const config=loadPoolConfig(configPath);
  const client=new RuntimeClient(config.runtime_config);
  const reference=issueContext({config,purpose:'dsh-root-pool'}).context_ref;
  const context=resolveContext({config,reference,sessionsRoot:client.config.central?.sessionsRoot,inspectCaller:true});
  let json='';process.stdin.setEncoding('utf8');
  if(action!=='capabilities')for await(const s of process.stdin){json+=s;if(Buffer.byteLength(json)>48000)throw Error();}
  const input=json?JSON.parse(json.replace(/^\uFEFF/,'')):{};
  const result=await client.call('studio',identityFor(context,'subscription',config.allow_write),{action,input});
  console.log(JSON.stringify(result));
  if(result.error&&result.status!=='paused')process.exitCode=1;
}catch(error){
  console.log(JSON.stringify({error_code:/^[A-Z_0-9]{1,80}$/.test(error.code)?error.code:'STUDIO_CLIENT_UNCONFIRMED',automatic_retry:false}));
  process.exitCode=1;
}
