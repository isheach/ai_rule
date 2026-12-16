import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { writePrivate, writePrivateJson } from '../runtime/store.mjs';
import { PROVIDER_SESSION_ID, providerError } from './config.mjs';
import { validFindings } from './vision-review.mjs';
import { validGeneratedImage } from './image-generation.mjs';

const hex = /^[a-f0-9]{64}$/;
const receiptFile = /^[a-f0-9]{64}\.json$/;
const statuses = new Set(['preparing', 'running', 'completed', 'failed', 'cancelled', 'unknown_after_disconnect']);
const unavailable = () => providerError('PROVIDER_RECEIPT_UNREADABLE', 'The isolated task receipt could not be verified. Do not repeat the task.', 'unknown');

function ordinaryDirectory(directory, create) {
  if (create) {
    try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw unavailable(); }
  }
  try {
    if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync.native(directory) !== directory) throw unavailable();
    return directory;
  } catch (error) {
    if (!create && error.code === 'ENOENT') return null;
    throw unavailable();
  }
}

function openKey(directory) {
  const filename = path.join(directory, 'fingerprint-key');
  try { fs.lstatSync(filename); }
  catch (error) {
    if (error.code !== 'ENOENT') throw unavailable();
    if (fs.readdirSync(directory).some(name => /^scope-[a-f0-9]{64}$/.test(name)) && !fs.existsSync(filename)) throw unavailable();
    try { writePrivate(filename, randomBytes(32), { replace: false }); }
    catch (cause) { if (cause.code !== 'EEXIST') throw unavailable(); }
  }
  try {
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.size !== 32) throw unavailable();
    return fs.readFileSync(filename);
  } catch { throw unavailable(); }
}

function read(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) throw unavailable();
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state.schema !== 1 || !PROVIDER_SESSION_ID.test(state.id) || !hex.test(state.fingerprint) || !hex.test(state.owner) ||
        !['pool', 'sol'].includes(state.entry) || !['gemini', 'antigravity-claude'].includes(state.backend) ||
        !['accepted', 'not_accepted', 'unknown'].includes(state.admission) || !statuses.has(state.status) || typeof state.sent !== 'boolean' ||
        (state.generate!==undefined && (state.generate!==true || !['gemini','antigravity-claude'].includes(state.backend) || state.entry!=='pool')) ||
        (state.generate && state.status==='completed' && !state.safe?.generated_image) ||
        !Number.isSafeInteger(state.count) || state.count < (state.generate||state.sourceJob===true?0:1) || state.count > 4) throw unavailable();
    if (state.safe) for (const [key, value] of Object.entries(state.safe)) {
      if (state.generate && state.sent) {
        if(key==='reference_handoff' && ['matched','unconfirmed','omitted','mismatch','none'].includes(value))continue;
        if(state.safe.error_code==='PROVIDER_IMAGE_GENERATION_FAILED') {
          if(key==='reason_source' && ['tool_event','model_report','none'].includes(value))continue;
          if(key==='generation_reason' && ['region_unavailable','rate_limit','content_policy','reference_path','input_size','authentication','permission',
            'timeout','network','service_unavailable','invalid_request','not_reported'].includes(value))continue;
        }
      }
      if (state.generate && state.sent && state.status==='completed' && key==='generated_image' && validGeneratedImage(value)) continue;
      if (key === 'findings' && validFindings(value, state.count)) continue;
      if (key === 'close_warning' && typeof value==='string' && /^(close_timeout|close_disconnected|worker_stopped|exit_-?\d{1,10})$/.test(value)) continue;
      if (key === 'attachment_sizes' && typeof value === 'string' && value.split('.').length === state.count &&
        value.split('.').every(s => /^[1-9]\d{0,3}x[1-9]\d{0,3}(?:-resized)?$/.test(s))) continue;
      if (!['verdict', 'model', 'effort', 'actual_model', 'error_code','model_evidence','selected_model','failure_stage','setup_reason'].includes(key) ||
          (value !== null && (typeof value !== 'string' || !/^[a-zA-Z0-9_.:-]{1,120}$/.test(value)))) throw unavailable();
    }
    return { ...state, file };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw unavailable();
  }
}

export function createIsolatedImageStore(directory) {
  if (!path.isAbsolute(directory ?? '')) throw unavailable();
  const root = ordinaryDirectory(directory, true);
  const key = openKey(root);
  const digest = (...parts) => createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
  const index = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const scope = (rootId, create) => ordinaryDirectory(path.join(root, `scope-${index('scope', rootId)}`), create);
  const filename = (rootId, idempotencyKey, create) => {
    const directory = scope(rootId, create);
    return directory && path.join(directory, `${index('task', idempotencyKey)}.json`);
  };

  return Object.freeze({
    owner: (rootId, childId) => digest('owner', rootId, childId),
    fingerprint: (...parts) => digest('request', ...parts),
    filename,
    read,
    byId(rootId, id) {
      const directory = scope(rootId, false);
      if (!directory || !PROVIDER_SESSION_ID.test(id)) return null;
      for (const name of fs.readdirSync(directory).filter(name => receiptFile.test(name))) {
        const saved = read(path.join(directory, name));
        if (saved?.id === id) return saved;
      }
      return null;
    },
    write(task, patch, create = false) {
      const { file, id, owner, fingerprint, entry, backend, count } = task;
      const { sent, status, admission, safe } = { ...task, ...patch };
      try {
        const value = { schema: 1, id, owner, fingerprint, entry, backend, count, sent, status, admission,
          ...(task.generate ? {generate:true} : {}), ...(task.sourceJob ? {sourceJob:true} : {}),
          ...(safe ? { safe } : {}) };
        // Transient Windows file locks can delay a replacement. Retry only
        // local atomic persistence, never a provider call or an initial claim.
        for(let attempt=0;;attempt++){
          try { writePrivateJson(file,value,{replace:!create});break; }
          catch(e){
            if(create||attempt>=5||!['EPERM','EBUSY','EACCES'].includes(e.code))throw e;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
          }
        }
      } catch (error) {
        if (create && error.code === 'EEXIST') return false;
        throw unavailable();
      }
      Object.assign(task, patch);
      return true;
    }
  });
}
