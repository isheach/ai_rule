import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {writePrivateJson} from '../runtime/store.mjs';

export const sha=value=>createHash('sha256').update(value).digest('hex');
export const roles={advice:'建议',prompt:'提示词',design:'独立设计',source:'绘图源码',svg:'矢量原稿',bitmap:'工具生图',
  render:'渲染导出',modify:'修改',review:'审阅',vision:'看图',implementation:'实施',code:'代码',document:'文档',research:'调研',test:'测试',device:'实机验收',discussion:'讨论'};
export const labels={gemini:'Gemini','antigravity-claude':'反重力 Claude',claude:'Claude Code',dsh:'OpenCode Go DSF','workbuddy-dsf':'WorkBuddy DSF',hy4:'HY4',terra:'Terra',sol:'Sol',host:'Codex'};
export const roleField={type:'string',enum:Object.keys(roles),description:'Actual assignment. A suggestion never proves implementation, execution or drawing.'};
export const short=(value,n=140)=>typeof value==='string'&&value.length<=n&&/^[a-zA-Z0-9_.:+ -]+$/.test(value)?value:null;
export function evidence(receipt={},assignment={}){
  const done=receipt.status==='completed', provider=receipt.backend??receipt.requested_backend;
  const actor=labels[provider]??'未核实';
  const actual=short(receipt.actual_model??receipt.returned_model);
  const selected=short(receipt.selected_model??receipt.configured_model??receipt.executor_settings?.model??assignment.model);
  const role=assignment.role??(receipt.purpose==='image_generation'?'bitmap':receipt.attachments?'vision':'discussion');
  const sent=receipt.dispatched===true;
  const img=done&&sent&&receipt.purpose==='image_generation'&&
    /^[a-f0-9]{64}$/.test(receipt.generated_image?.sha256??'')&&receipt.generated_image.bytes>0&&
    ['image/png','image/jpeg'].includes(receipt.generated_image.mime_type)&&['gemini','antigravity-claude'].includes(provider);
  const answer=receipt.answer??receipt.receipt?.answer;
  const text=done&&receipt.dispatched!==false&&typeof answer==='string'&&!!answer.trim();
  const seen=sent&&receipt.attachments>0&&text&&receipt.purpose!=='image_generation';
  const steps=[];
  if(img)steps.push(actor+' 调用 Google generate_image 生成位图');
  else if(seen)steps.push(actor+' 收到图片并返回文字');
  else if(text)steps.push(actor+' 返回文字');
  const tools=Object.entries(receipt.tool_requests??{}).filter(([n,count])=>short(n)&&Number.isSafeInteger(count)&&count>0);
  if(tools.length)steps.push('客户端工具 '+tools.map(([n,count])=>n+' × '+count).join('，'));
  const calls=receipt.receipt?.native_tool_calls;
  if(Number.isSafeInteger(calls)&&calls>0)steps.push('原生工具调用 '+calls+' 次');
  if(receipt.tool_diagnostic)steps.push(receipt.tool_diagnostic);
  if(receipt.error_code)steps.push('错误 '+receipt.error_code);
  const verified=!!(role==='bitmap'?img:role==='vision'?seen:
    ['discussion','advice','review','prompt'].includes(role)?text:false);
  return {requested:short(assignment.backend)??provider??null,role,deliverable:roles[role],entry:assignment.entry??'dsh-framework',
    task_id:receipt.task_id??null,parent_id:short(assignment.parentId),executor:sent||done&&receipt.dispatched!==false?actor:'未核实',
    selected_model:selected,selected_effort:short(receipt.effort??receipt.reasoning_effort??assignment.reasoningEffort),
    returned_model:actual,model_evidence:actual?'response':receipt.model_evidence==='locked_session_only'?'locked_session_only':selected?'requested_only':'unknown',
    steps,attachments:receipt.attachments??0,output:img?receipt.generated_image:null,
    verification:verified?'delivered':done?'insufficient_evidence':receipt.status??'unknown',
    missing:verified?[]:[roles[role]+'缺少可核验的交付证据'],usage:receipt.usage??null};
}

export function summary(v){
  return ['用户指定 '+[v.requested,v.selected_model,v.deliverable].filter(Boolean).join(' · '),
    '实际执行 '+v.executor+' · '+(v.returned_model??(v.model_evidence==='locked_session_only'?'会话锁定，服务未回报型号':'服务未回报型号')),
    '分工 '+(v.steps.join('，')||'尚无可核实成果'),'原稿与成品 '+(v.output?.relative_path??'无已核验文件'),
    '验证 '+v.verification,'未完成 '+(v.missing.join('，')||'无')].join('\n');
}

// Never persist prompts, answers, file paths, credentials or host context.
export function ledger(directory) {
  const root=path.join(directory,'delivery-v1');
  let cache=null;
  const key=(scope,id)=>path.join(root,sha(JSON.stringify([scope,id]))+'.json');
  function read(scope,id){
    if(!id)return null;
    try{return JSON.parse(fs.readFileSync(key(scope,id),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;return null;}
  }
  return {read,
    record(scope,args,r){
      if(!r?.task_id||!scope)return r;
      const saved=read(scope,r.task_id);
      const spec=saved?.spec??{role:args.role,model:short(args.model),backend:short(args.backend),parentId:short(args.parentId),reasoningEffort:short(args.reasoningEffort)};
      const delivery=evidence(r,spec);
      if(saved?.verified&&r.status==='completed'&&delivery.verification==='insufficient_evidence'&&saved.steps){
        delivery.steps=saved.steps;delivery.verification='delivered';delivery.missing=[];
      }
      const rec={scope,task_id:r.task_id,spec,entry:delivery.entry,model_evidence:delivery.model_evidence,effort:delivery.selected_effort,
        dispatched:r.dispatched??null,elapsed_ms:r.elapsed_ms??r.duration_ms??null,usage:delivery.usage,executor:delivery.executor,model:delivery.selected_model,returned_model:delivery.returned_model,
        role:delivery.role,steps:delivery.steps,delivery_summary:summary({...delivery,output:delivery.output?{relative_path:'SHA-256 '+delivery.output.sha256}:null}),verified:delivery.verification==='delivered',status:r.status,
        sha256:delivery.output?.sha256,attachments:delivery.attachments,time:new Date().toISOString()};
      fs.mkdirSync(root,{recursive:true,mode:0o700});
      writePrivateJson(key(scope,r.task_id),rec);
      if(cache)cache=[rec,...cache.filter(x=>x.task_id!==rec.task_id||x.scope!==scope)].slice(0,50);
      return {...r,delivery,delivery_summary:summary(delivery)};
    },
    list(){
      if(cache)return cache;
      if(!fs.existsSync(root))return [];
      return cache=fs.readdirSync(root).filter(f=>/^[a-f0-9]{64}\.json$/.test(f)).flatMap(f=>{
        try{return [JSON.parse(fs.readFileSync(path.join(root,f),'utf8'))];}catch{return [];}
      }).sort((a,b)=>b.time.localeCompare(a.time)).slice(0,50);
    }
  };
}