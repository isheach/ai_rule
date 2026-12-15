import fs from 'node:fs';
import path from 'node:path';
import {canonicalFileWithin,canonicalDirectoryWithin} from '../hy4/policy.mjs';
import {writePrivate} from '../runtime/store.mjs';
import {executionScope} from '../execution-permissions.mjs';
import {sha} from './evidence.mjs';
import {fail} from './plan.mjs';

export function workspace(runtime,actor,job){
  const {cwd,grant,allowWrite}=runtime.taskWorkspace(actor,job.cwd);
  if(!allowWrite||cwd!==job.cwd)fail('STUDIO_OUTPUT_DENIED');
  const folder='dsh-design-'+job.id;
  const root=path.join(cwd,folder);
  const permit=file=>executionScope(grant,{backend:'dsh',permissionMode:'workspace-write',capability:'workspace-write',writes:[{mode:'create',path:file}]});
  const check=()=>runtime.workspacePolicy?.recheck(grant.project_root,cwd);
  const name=p=>path.join(root,p);
  const target=p=>canonicalFileWithin(cwd,name(p));
  const relative=p=>folder+'/'+p;
  function read(file){
    check();
    const canonical=canonicalFileWithin(cwd,path.join(cwd,file));
    const s=fs.lstatSync(canonical);
    if(!s.isFile()||s.nlink!==1||s.size>36000000)fail('STUDIO_FILE_REFUSED');
    return fs.readFileSync(canonical);
  }
  function prepare(){
    check();
    if(!fs.existsSync(root)){
      permit(root);fs.mkdirSync(root,{mode:0o700});
    }
    canonicalDirectoryWithin(cwd,root);
    for(let i=1;i<=job.authors.length;i++){
      const dir=name('author-'+i);
      if(!fs.existsSync(dir)){permit(dir);fs.mkdirSync(dir,{mode:0o700});}
      canonicalDirectoryWithin(cwd,dir);
    }
  }
  function put(p,data,info){
    check();
    const file=target(p),digest=sha(data);
    if(fs.existsSync(file)){
      if(sha(read(relative(p)))!==digest)fail('STUDIO_OUTPUT_CHANGED');
    }else{permit(file);writePrivate(file,data,{replace:false});}
    if(info){
      const found=job.files.find(f=>f.path===p);
      if(found&&found.sha256!==digest)fail('STUDIO_OUTPUT_CHANGED');
      if(found&&found.task_id===info.task_id&&info.opinion&&found.opinion==='UNRATED')found.opinion=info.opinion;
      if(!found)job.files.push({...info,path:p,sha256:digest,bytes:Buffer.byteLength(data)});
    }
    return p;
  }
  function verified(p){
    const bytes=read(relative(p));
    if(sha(bytes)!==job.files.find(f=>f.path===p)?.sha256)fail('STUDIO_OUTPUT_CHANGED');
    return bytes;
  }
  function verify(){
    return job.files.flatMap(f=>{try{verified(f.path);return [];}catch{return [f.path];}});
  }
  return {put,read,verified,verify,prepare,relative,target,folder};
}
const escape=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
export const authorName=a=>a.backend+' / '+a.model;
export function report(j){
  const {id,status,phase,authors,files,started,ended,error,rounds,peerReview,maxCalls,verifyFinal}=j;
  const calls=[...(j.prior??[]),...Object.values(j.steps)].map(({answer,raw,...step})=>step).sort((a,b)=>a.started-b.started);
  const missing=[];
  const work=authors.map((a,i)=>{
    const own=files.filter(f=>f.author===i+1);
    const original=own.filter(f=>['source','native'].includes(f.type));
    const pictures=own.filter(f=>['render','native'].includes(f.type));
    const latest=pictures.filter(f=>f.version===rounds+1);
    const name=authorName(a);
    if(!original.length)missing.push(name+' 缺原稿');
    if(!latest.length)missing.push(name+' 缺最终成图');
    if(latest.some(f=>!f.checks?.ok))missing.push(name+' 需要检查画面或交互');
    if(verifyFinal&&!calls.some(c=>c.tag==='final-'+i&&c.opinion==='PASS'))missing.push(name+' 未取得最终看图通过意见');
    return {author:i+1,requested:name,original:original.map(f=>f.path),exports:pictures.map(f=>f.path),
      revisions:original.slice(1).map((f,k)=>({version:f.version,changed:f.sha256!==original[k].sha256,from:original[k].sha256,to:f.sha256})),
      steps:original.length?name+(a.format==='bitmap'?' 调用 Google generate_image 生成位图':' 绘制 '+a.format.toUpperCase()+(pictures.length?'，浏览器导出 PNG':'')):name+' 尚无可核验原稿'};
  });
  if(error)missing.push(error);
  const retries=(j.prior??[]).map(c=>c.backend+' '+c.error+'，已单独授权重试');
  const actual=[...new Set(calls.filter(c=>c.dispatched).map(c=>c.backend+' / '+(c.returned_model??c.selected_model+(c.model_evidence==='locked_session_only'?'（会话锁定）':'（投送，未回报型号）'))))];
  const tool=calls.filter(c=>c.role==='texture'&&c.status==='completed');
  const checked=calls.filter(c=>['review','peer','final'].includes(c.role)&&c.dispatched&&c.status==='completed'&&c.attachments>0);
  const verification='工具检查 '+files.filter(f=>f.checks?.ok).length+'/'+files.filter(f=>f.checks).length+'，模型看图回执 '+checked.length+' 份';
  const summary=['用户指定 '+authors.map(a=>authorName(a)+' · '+a.format).join('，'),
    '实际执行 '+(actual.join('，')||'未确认投送'),'分工 '+work.map(w=>w.steps).concat(tool.map(t=>t.backend+' 另行生成贴图')).join('，'),
    '原稿与成品 '+(work.flatMap(w=>[...w.original,...w.exports]).join('，')||'尚无'),
    '验证 '+verification,...retries,'未完成 '+(missing.join('，')||(status==='completed'?'无':'任务尚未结束'))].join('\n');
  return {schema:1,entry:'dsh-framework/studio_task',task_id:id,status,phase,started,ended,error,rounds,peerReview,
    verifyFinal,maxCalls,timeBudgetMs:j.timeBudgetMs,timeoutMs:j.timeoutMs,time_changes:j.timeChanges??[],authors,work,files,calls,missing,verification,delivery_summary:summary};
}
export function gallery(r){
  return '<!doctype html><html lang=zh-CN><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src \'self\'"><title>DSH · 设计交付</title>'+
    '<style>body{font:16px/1.65 system-ui;color:#172b35;background:#f5f6f8;margin:4vw}main{display:flex;gap:16px;flex-wrap:wrap}section{flex:1 1 350px;background:white;padding:20px;border-radius:14px;min-width:0}img{width:100%;object-fit:contain;max-height:62vh}small,pre{overflow-wrap:anywhere;white-space:pre-wrap}a{color:#036857}figure{margin:1em 0}</style>'+
    '<h1>设计交付 · '+escape(r.status)+'</h1><pre>'+escape(r.delivery_summary)+'</pre><main>'+
    r.work.map(w=>'<section><h2>'+escape(w.requested)+'</h2>'+(w.original.length?'':'<p>缺稿，未代画</p>')+
      r.files.filter(f=>f.author===w.author).map(f=>'<figure>'+(['render','native','texture'].includes(f.type)?'<img src="'+escape(f.path)+'">':'')+
        '<figcaption><a download href="'+escape(f.path)+'">'+escape(f.path)+'</a> '+escape(f.checks?(f.checks.ok?'工具检查通过':'待核查'):'')+
        '<br><small>SHA-256 '+escape(f.sha256)+'</small></figcaption></figure>').join('')+
      w.revisions.map(d=>'<p>第 '+d.version+' 版 · '+(d.changed?'原稿有变更':'原稿未变更')+'</p>').join('')+'</section>').join('')+
    '</main><p><a href="report.json">脱敏记录</a> · '+escape(r.task_id)+'</p></html>';
}
