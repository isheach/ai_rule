// DSH can replay read_image results inline or as a synthetic user frame after
// a group of tools. Project only those results for the protected text route.
// Never change the native session, fetch a URL, or turn a user's image into text.
const note = '[DSH: tool image omitted on the text-only DSF route. No pixels were delivered. Use the supplied visual review for implementation. Request separate visual review if needed.]';
const imageTypes = new Set(['image_url', 'image', 'input_image']);
const isImage = part => imageTypes.has(part?.type);
const isReadImage = tool => tool?.type === 'function' && tool.function?.name === 'read_image';

// The local Go broker accepts at most 512 messages, independent of byte
// count. Start reducing earlier, without depending on the last receipt.
const historyThreshold = 384;
function priorExchanges(messages, keepRecent = false) {
  const request=messages.findLastIndex(m=>m?.role==='user' && !(Array.isArray(m.content) &&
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

export function prepareDsfChat(body) {
  if (!Array.isArray(body?.messages)) return { body, omitted: 0 };
  const tools = Array.isArray(body.tools) ? body.tools.filter(t => !isReadImage(t)) : undefined;
  if (isReadImage(body.tool_choice)) return { code: 'DSH_IMAGE_REVIEW_REQUIRED' };
  let omitted = 0;
  const messages = [];
  for (const msg of body.messages) {
    const content = msg?.content;
    if (!Array.isArray(content) || !content.some(isImage)) {
      messages.push(msg);
      continue;
    }
    // pi-ai may insert a compatibility acknowledgement between the tools
    // and their attached images. An unrelated user message is never rewritten.
    const prev = messages.at(-1);
    const afterTool = prev?.role === 'tool' || (prev?.role === 'assistant' &&
      prev.content === 'I have processed the tool results.' && messages.at(-2)?.role === 'tool');
    const generated = msg.role === 'user' && afterTool && content[0]?.type === 'text'
      && content[0].text === 'Attached image(s) from tool result:' && content.slice(1).every(isImage);
    if (!generated && msg.role !== 'tool') return { code: 'DSH_IMAGE_REVIEW_REQUIRED' };
    omitted += content.filter(isImage).length;
    const parts = generated ? [] : content.filter(part => !isImage(part));
    messages.push({ ...msg, content: [...parts, { type: 'text', text: note }] });
  }
  if (!omitted && tools?.length === body.tools?.length) return { body, omitted };
  return { body: { ...body, messages, ...(tools ? { tools } : {}) }, omitted };
}
