// Tool outputs in a previous session can include images which were never
// approved for forwarding. Keep current-turn media, never replay those old pixels.
const note = '[DSH: earlier image not resent. Read the authorized file again if needed.]';
const isImage = part => ['image_url','image','input_image'].includes(part?.type);
const toolFrame = msg => Array.isArray(msg.content) && msg.content[0]?.text === 'Attached image(s) from tool result:'
  && msg.content.length>1 && msg.content.slice(1).every(isImage);

// The local Go broker accepts at most 512 messages, independent of byte
// count. Start reducing earlier, without depending on the last receipt.
const historyThreshold = 384;
function priorExchanges(messages, keepRecent = false) {
  const request=messages.findLastIndex(m=>m?.role==='user' && !toolFrame(m) && !(Array.isArray(m.content) &&
    m.content.length===1 && m.content[0]?.text===note));
  const boundary=keepRecent?Math.max(request,messages.length-64):request;
  const out=[];
  let archived=0;
  let summaries=[];
  const flush=()=>{
    if(!summaries.length)return;
    const names=[...new Set(summaries.flatMap(s=>s.names))];
    const summary='[DSH: prior tool history condensed ('+names.join(', ')+'). Outcomes omitted. Check current files before continuing.]';
    out.push({role:'assistant',content:[...summaries.map(s=>s.text).filter(Boolean),summary].join('\n')});
    summaries=[];
  };
  for(let i=0;i<messages.length;i++){
    const msg=messages[i], calls=msg?.tool_calls;
    if (msg?.role!=='assistant' || !Array.isArray(calls) || !calls.length || i+calls.length>=boundary ||
        (msg.content!=null && typeof msg.content!=='string')) { flush();out.push(msg);continue; }
    const ids=new Set(calls.map(c=>c?.id));
    const results=messages.slice(i+1,i+1+calls.length);
    if(ids.size!==calls.length || ids.has(undefined) || results.some(r=>r?.role!=='tool' || !ids.delete(r.tool_call_id)) ||
        messages[i+1+calls.length]?.role==='tool') {flush();out.push(msg);continue;}
    const names=calls.map(c=>c.function?.name).filter(n=>typeof n==='string' && /^[a-zA-Z0-9_-]{1,80}$/.test(n));
    if(names.length!==calls.length){flush();out.push(msg);continue;}
    summaries.push({names,text:msg.content});
    archived+=calls.length;
    i+=calls.length;
  }
  flush();
  return {messages:out,archived};
}

export function boundDsfHistory(body,{recover=false}={}) {
  if (!Array.isArray(body?.messages)) return { body };
  const before = Buffer.byteLength(JSON.stringify(body));
  const many=body.messages.length>=historyThreshold;
  if (!many && before < 256 * 1024) return { body };
  let last = body.messages.length;
  while(last && body.messages[last-1]?.role==='tool') last--;
  let pruned=0;
  const shorten = text => {
    if (typeof text!=='string' || text.length<=3072) return text;
    const chars=Array.from(text);
    if (chars.length<=3072) return text;
    pruned++;
    return chars.slice(0,1536).join('')+'\n[DSH: middle of earlier tool output omitted here. Read the current file or range again before relying on it.]\n'+chars.slice(-512).join('');
  };
  const messages=body.messages.map((msg,index)=>{
    if (index>=last || msg?.role!=='tool') return msg;
    const content=Array.isArray(msg.content) ? msg.content.map(p=>p?.type==='text'?{...p,text:shorten(p.text)}:p) : shorten(msg.content);
    return {...msg,content};
  });
  // On large histories bound a single generation, leaving the chosen model,
  // thinking level, and the job's own deadline unchanged.
  const next={...body,messages};
  let archived=0;
  if(many || ((recover || before>=512*1024) && Buffer.byteLength(JSON.stringify(next))>192*1024)){
    let compact=priorExchanges(messages);
    // A single exceptionally long turn can itself exceed the count limit.
    // Keep recent messages and any group overlapping the boundary intact.
    if(compact.messages.length>=historyThreshold) compact=priorExchanges(messages,true);
    if(compact.archived && ((many && compact.messages.length<messages.length) ||
       Buffer.byteLength(JSON.stringify(compact.messages))<Buffer.byteLength(JSON.stringify(messages)))){
      next.messages=compact.messages;
      archived=compact.archived;
    }
  }
  for (const key of ['max_tokens','max_completion_tokens']) {
    if (Number.isSafeInteger(next[key]) && next[key]>16384) next[key]=16384;
  }
  if (!pruned && !archived && next.max_tokens===body.max_tokens && next.max_completion_tokens===body.max_completion_tokens) return {body};
  return {body:next,history:{prior_tool_blocks_shortened:pruned,original_bytes:before,
    original_messages:body.messages.length,sent_messages:next.messages.length,
    ...(archived?{prior_tool_exchanges_condensed:archived}:{}),
    sent_bytes:Buffer.byteLength(JSON.stringify(next)),output_limit:next.max_completion_tokens??next.max_tokens??null}};
}

// Only classify the current turn. An old failed command can stay in native
// history for many subsequent successful turns.
export function currentToolDiagnostic(messages) {
  if(!Array.isArray(messages))return null;
  for(let i=messages.length-1;i>=0;i--){
    const m=messages[i];
    if(m?.role==='user'&&!toolFrame(m))break;
    if(m?.role!=='tool')continue;
    const text=typeof m.content==='string'?m.content:
      Array.isArray(m.content)?m.content.map(p=>p?.text).join(''):'';
    if(/SetNamedSecurityInfoW failed \(Win32 5\): grantWrite\(/.test(text))return 'WINDOWS_WORKSPACE_ACL_DENIED';
    if(/PermissionError: \[Errno 13\] Permission denied|UnauthorizedAccessException|Access to the path .+ is denied/.test(text))
      return 'FILE_ACCESS_DENIED';
  }
  return null;
}

export function prepareDsfChat(body, attachments=[]) {
  if (!Array.isArray(body?.messages)) return {body, omitted:0, images:0};
  const current=body.messages.findLastIndex(m=>m.role==='user' && !toolFrame(m));
  if (current<0 && attachments.length) return {code:'DSH_IMAGE_MESSAGE_INVALID'};
  let images=0, omitted=0;
  const messages=[], extras=new Map();
  for(const [index,msg] of body.messages.entries()){
    let content=msg.content;
    if(index===current && attachments.length){
      content=[...(Array.isArray(content)?content:[{type:'text',text:content}]),...attachments];
    }
    if(!Array.isArray(content)||!content.some(isImage)){messages.push(msg);continue;}
    const media=content.filter(isImage);
    const text=content.filter(p=>!isImage(p));
    if(index<current){
      omitted+=media.length;
      messages.push({...msg,content:[...text,{type:'text',text:note}]});
      continue;
    }
    // Chat Completions expects image_url parts on a user turn, after
    // all corresponding tool responses, even for parallel tool calls.
    if(!['user','tool'].includes(msg.role)||media.some(p=>p.type!=='image_url' ||
        !/^data:image\/(?:png|jpeg|webp|gif);base64,/.test(p.image_url?.url))) return {code:'DSH_IMAGE_MESSAGE_INVALID'};
    images+=media.length;
    if(msg.role==='user') messages.push({...msg,content});
    else {
      messages.push({...msg,content:text.length?text:'Image attached below.'});
      extras.set(messages.at(-1),media);
    }
  }
  const out=[],pending=[];
  for(const msg of messages){
    if(msg.role!=='tool' && pending.length)out.push({role:'user',content:pending.splice(0)});
    if(extras.has(msg))pending.push(...extras.get(msg));
    out.push(msg);
  }
  if(pending.length)out.push({role:'user',content:pending});
  return {body: images || omitted ? {...body,messages:out}:body, images, omitted};
}
