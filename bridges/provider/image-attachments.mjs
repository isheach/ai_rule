import { execFile } from 'node:child_process';
import path from 'node:path';
import { providerError } from './config.mjs';

const maxFile = 5 * 1024 * 1024;
const maxBatch = 12 * 1024 * 1024;
const invalid = () => providerError('PROVIDER_IMAGE_INPUT_INVALID', 'Supply explicit project-relative PNG or JPEG attachment paths.');
const failedRead = () => providerError('PROVIDER_IMAGE_READ_REFUSED', 'An attachment could not be verified as an authorized bounded image.');
const windowsDevice = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\.|$)/i;
const protectedFolder = /^(?:\.git|\.codex|\.gemini|\.ssh|\.aws|\.azure)$/i;

export function validateImageAttachmentPaths(paths) {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 4) throw invalid();
  const seen = new Set();
  return paths.map(filename => {
    if (typeof filename !== 'string' || filename.length > 240 || /[\x00-\x1f:*?"<>|]/.test(filename) || !/\.(?:png|jpe?g)$/i.test(filename)) throw invalid();
    const parts = filename.split(/[\\/]/);
    if (parts.length > 24 || parts.some(part => !part || /[. ]$/.test(part) || windowsDevice.test(part) || protectedFolder.test(part))) throw invalid();
    const normalized = parts.join('\\');
    if (seen.has(normalized.toLowerCase())) throw invalid();
    seen.add(normalized.toLowerCase());
    return normalized;
  });
}

function int(value) {
  const buffer = Buffer.allocUnsafe(4);
  buffer.writeInt32LE(value);
  return buffer;
}

function utf8(value) {
  const bytes = Buffer.from(value, 'utf8');
  return [int(bytes.length), bytes];
}

function unpack(output, count) {
  if (!Buffer.isBuffer(output) || output.length < 8 || !output.subarray(0, 4).equals(Buffer.from('DSHI')) || output.readInt32LE(4) !== count) throw failedRead();
  const found = [];
  let offset = 8, total = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 13 > output.length) throw failedRead();
    const kind = output[offset], width = output.readInt32LE(offset + 1), height = output.readInt32LE(offset + 5), length = output.readInt32LE(offset + 9);
    offset += 13;
    total += length;
    if (![1, 2].includes(kind) || width < 1 || height < 1 || width > 4096 || height > 4096 || width * height > 10000000 ||
      length <= 0 || length > maxFile || total > maxBatch || offset + length > output.length) throw failedRead();
    found.push({ mimeType: kind === 1 ? 'image/png' : 'image/jpeg', width, height, bytes: output.subarray(offset, offset + length) });
    offset += length;
  }
  if (offset !== output.length) throw failedRead();
  return found;
}

export function readImageAttachments({ root, paths, readerPath, signal }) {
  const safe = validateImageAttachmentPaths(paths);
  if (process.platform !== 'win32' || typeof root !== 'string' || !/^[A-Za-z]:\\/.test(root) || !path.isAbsolute(readerPath ?? '')) {
    throw providerError('PROVIDER_IMAGE_READER_UNAVAILABLE', 'The hosted Windows attachment reader is unavailable.');
  }
  const request = Buffer.concat([...utf8(root), int(safe.length), ...safe.flatMap(utf8)]);
  return new Promise((resolve, reject) => {
    const child = execFile(readerPath, [], { windowsHide: true, shell: false, encoding: 'buffer', timeout: 15000,
      maxBuffer: maxBatch + 128, signal, cwd: path.dirname(readerPath) }, (error, output) => {
      if (signal?.aborted) { reject(providerError('PROVIDER_CANCELLED', 'The attachment was not read because this task stopped.')); return; }
      if (error) { reject(failedRead()); return; }
      try { resolve(unpack(output, safe.length)); }
      catch (cause) { reject(cause); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(request);
  });
}
