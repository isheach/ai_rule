import {RuntimeError} from '../runtime/store.mjs';
import {validateImageAttachmentPaths} from '../provider/image-attachments.mjs';
import {browser} from './render.mjs';

export function fail(code){throw new RuntimeError(code,code,409);}
const bounded=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const fields=(v,list)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).every(k=>list.includes(k));
const author=a=>fields(a,['backend','model','format'])&&['Gemini','Antigravity Claude'].includes(a.backend)&&
  typeof a.model==='string'&&new RegExp('^'+(a.backend==='Gemini'?'gemini':'claude')+'-[a-zA-Z0-9_.:-]{1,112}$').test(a.model);
export const capabilities=images=>({
  entry:'dsh-framework/studio_task',default_execution:'current-chat',transport:'agy-acp',available:!!images,
  browser:!!browser(),authors:{'Antigravity Claude':['svg','html','canvas',...(images?.capabilities().image_generation?['bitmap']:[])],Gemini:['svg','html','canvas',...(images?.capabilities().image_generation?['bitmap']:[])]},
  native_bitmap:[],bitmap_tool:images?.capabilities().image_generation?['Gemini','Antigravity Claude']:[],local_renderer:'Chrome/Edge headless',max_authors:4,max_rounds:3,
  tools:['offline_render','screenshot','interaction','authorized_gemini_texture'],fresh_sessions:true,
  limits:'No author shell or workspace. Each new model call consumes one unit from maxCalls. Model availability is known only on dispatch.'
});
export function plan(input){
  const bad=()=>fail('STUDIO_INVALID_REQUEST');
  if(!fields(input,['cwd','brief','authors','rounds','peerReview','verifyFinal','sizes','fonts','interactions','referenceImages',
    'acceptAntigravityUsage','acceptImageAttachments','textureTool','maxCalls','timeBudgetMs','timeoutMs','idempotencyKey']))bad();
  const {cwd,brief,authors,rounds=0,peerReview=false,verifyFinal=false,sizes=[{width:960,height:640}],
    fonts=[],interactions=[],referenceImages=[],textureTool,maxCalls,timeBudgetMs=900000,timeoutMs=360000,idempotencyKey}=input;
  if(typeof idempotencyKey!=='string'||!/^[a-zA-Z0-9_-]{5,96}$/.test(idempotencyKey)||typeof cwd!=='string'||
    typeof brief!=='string'||!brief.trim()||Buffer.byteLength(brief)>6000||!bounded(rounds,0,3)||!bounded(maxCalls,1,64)||
    !bounded(timeBudgetMs,5000,7200000)||!bounded(timeoutMs,1000,600000)||!Array.isArray(authors)||!bounded(authors.length,1,4)||
    typeof peerReview!=='boolean'||typeof verifyFinal!=='boolean'||peerReview&&(authors.length<2||!rounds))bad();
  if(!Array.isArray(sizes)||!bounded(sizes.length,1,4)||sizes.some(s=>!fields(s,['width','height'])||
    !bounded(s.width,64,3000)||!bounded(s.height,64,3000))||new Set(sizes.map(s=>s.width+'x'+s.height)).size!==sizes.length||
    !Array.isArray(fonts)||fonts.length>20||fonts.some(f=>typeof f!=='string'||!/^[\p{L}\d _-]{1,70}$/u.test(f))||
    !Array.isArray(interactions)||interactions.length>12||interactions.some(i=>!fields(i,['selector','expectText'])||
    ![i.selector,i.expectText].every(s=>typeof s==='string'&&s.length&&s.length<=128)))bad();
  for(const a of authors){
    if(!author(a)||!['svg','html','canvas','bitmap'].includes(a.format))bad();
    // Bitmap work is an explicit request for the provider's generate_image tool.
    if(a.format==='bitmap'&&(interactions.length||fonts.length||input.sizes))fail('STUDIO_NATIVE_SIZE_UNSUPPORTED');
  }
  if(textureTool!==undefined&&(!fields(textureTool,['backend','model','authorized'])||textureTool.authorized!==true||
     !author({backend:textureTool.backend,model:textureTool.model})||textureTool.backend!=='Gemini'||authors.some(a=>a.format==='bitmap')))bad();
  if(!Array.isArray(referenceImages)||referenceImages.length+(textureTool?1:0)>4)bad();
  if(input.acceptAntigravityUsage!==true||((rounds||verifyFinal||referenceImages.length||textureTool)&&input.acceptImageAttachments!==true))
    fail('STUDIO_CONSENT_REQUIRED');
  const count=authors.length;
  const minimum=count*(1+rounds*(1+(peerReview?count-1:1))+Number(verifyFinal));
  if(minimum>maxCalls)fail('STUDIO_BUDGET_INSUFFICIENT');
  return {cwd,brief,authors,rounds,peerReview,verifyFinal,sizes,fonts,interactions,
    referenceImages:referenceImages.length?validateImageAttachmentPaths(referenceImages).map(p=>p.replaceAll('\\','/')):[],
    textureTool,maxCalls,timeBudgetMs,timeoutMs,idempotencyKey};
}

// Extract a single fenced payload, without rewriting any byte of its contents.
// HTML/Canvas are saved as inert text. Only display untrusted SVG as a PNG preview.
export function artwork(raw,format){
  const fence=/^\s*\x60{3}(?:svg|html|xml)?[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}\s*$/i.exec(raw);
  const source=fence?fence[1]:raw;
  if(Buffer.byteLength(source)>60000||/<(?:iframe|base|frame|embed|object|form|portal|link)\b|<meta[^>]+http-equiv|javascript\s*:|<!ENTITY|<\?xml-stylesheet/i.test(source))fail('STUDIO_UNSAFE_MARKUP');
  if(format==='svg'){
    if(!/^\s*(?:<\?xml[^>]*>\s*)?<svg\b[^>]*>[\s\S]*<\/svg>\s*$/i.test(source))fail('STUDIO_SOURCE_MISSING');
    if(/<(?:script|foreignObject|animate\w*|set|a|style)\b|\son\w+\s*=|(?:href|src)\s*=\s*["'](?!#|dsh-asset:\d)|@import|url\(\s*["']?(?!#)[^#]/i.test(source))fail('STUDIO_UNSAFE_MARKUP');
  }else if(!/^\s*<(?:!doctype\s+html|html|div|body|style|canvas|main|section|head)\b/i.test(source)||
    format==='canvas'&&!/<canvas\b/i.test(source))fail('STUDIO_SOURCE_MISSING');
  return source;
}
export const studioActions=['capabilities','start','get','wait','pause','resume','retry','cancel','report','verify'];
