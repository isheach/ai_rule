import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { imageOutputScope } from '../execution-permissions.mjs';
import { providerError } from './config.mjs';
import { publishImage, readImageAttachments, validateImageAttachmentPaths } from './image-attachments.mjs';

export function outputPlan(workspace, args, id) {
  const writes = args.writes === undefined || (Array.isArray(args.writes) && !args.writes.length)
    ? [{mode:'create',path:path.join(workspace.cwd,(/claude/i.test(args.backend)?'claude-':'gemini-')+id+'.png')}] : args.writes;
  const task=imageOutputScope(workspace.grant,{...args,writes});
  const file=task.writes[0].path;
  const [relative]=validateImageAttachmentPaths([path.relative(workspace.cwd,file)]);
  return {task,file,relative,format:/\.png$/i.test(relative)?'png':'jpeg'};
}

export function ensureNewOutput(target) {
  try { fs.lstatSync(target.file); }
  catch (e) { if (e.code==='ENOENT') return; }
  throw providerError('PROVIDER_IMAGE_OUTPUT_EXISTS','Choose an unused filename. No existing file will be overwritten.');
}

// Images are delivered as ACP blocks. Give generate_image matching sanitized
// files inside its disposable working directory for use as ImagePaths.
export async function stageReferences(workspace, images, readerPath, signal) {
  const names=[];
  for (const image of images) {
    const relative='reference-'+(names.length+1)+(image.mimeType==='image/png'?'.png':'.jpg');
    await publishImage({root:workspace,relative,bytes:image.bytes,readerPath,signal});
    names.push(relative);
  }
  return names;
}

export async function collectGeneratedImage({brain, sessionId, readerPath, format, signal}) {
  const missing=()=>providerError('PROVIDER_IMAGE_OUTPUT_MISSING','No single new image was found for this generation. Do not repeat the task automatically.','accepted');
  if (!/^[a-zA-Z0-9_-]{1,120}$/.test(sessionId)) throw missing();
  const root=path.join(brain,sessionId);
  let files;
  try {
    if (!fs.lstatSync(root).isDirectory() || path.relative(root,fs.realpathSync.native(root))) throw missing();
    files=fs.readdirSync(root,{withFileTypes:true}).filter(f=>f.isFile() && /\.(png|jpe?g)$/i.test(f.name));
  } catch { throw missing(); }
  if (files.length!==1) throw missing();
  const [image]=await readImageAttachments({root,paths:[files[0].name],readerPath,signal,render:format});
  if(image.mimeType!=='image/'+format) throw missing();
  return image;
}

export async function deliverGeneratedImage(grant,image,readerPath,signal) {
  const target=grant.recheck();
  if (!target || target.file!==grant.output.file || !image?.bytes) {
    throw providerError('PROVIDER_IMAGE_OUTPUT_FAILED','The output location changed.','accepted');
  }
  ensureNewOutput(target);
  await publishImage({root:grant.allowedRoot,relative:target.relative,bytes:image.bytes,readerPath,signal});
  return {relative_path:target.relative, mime_type:image.mimeType, width:image.width,height:image.height,
    bytes:image.bytes.length,sha256:createHash('sha256').update(image.bytes).digest('hex')};
}

export function validGeneratedImage(item) {
  try {
    return item && Object.keys(item).length===6 && validateImageAttachmentPaths([item.relative_path])[0]===item.relative_path &&
      item.mime_type===(/\.png$/i.test(item.relative_path)?'image/png':'image/jpeg') &&
      [item.width,item.height].every(n=>Number.isInteger(n)&&n>0&&n<=4096) && item.width*item.height<=10000000 &&
      Number.isInteger(item.bytes) && item.bytes>8 && item.bytes<=20*1024*1024 && /^[a-f0-9]{64}$/.test(item.sha256);
  } catch { return false; }
}
