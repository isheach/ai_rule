import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { deflateSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { readImageAttachments, validateImageAttachmentPaths } from '../bridges/provider/image-attachments.mjs';
import { rejectUntilImageProviderVerified } from '../bridges/provider/image-admission.mjs';

function chunk(label, data) {
  const name = Buffer.from(label);
  let crc = 0xffffffff;
  for (const n of Buffer.concat([name, data])) {
    crc ^= n;
    for (let i = 0; i < 8; i++) crc = ((crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)) >>> 0;
  }
  const header = Buffer.alloc(4), footer = Buffer.alloc(4);
  header.writeUInt32BE(data.length); footer.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([header, name, data, footer]);
}

function png(width = 2, height = 1, animation = false, pixels = null, rgba = false) {
  const info = Buffer.alloc(13);
  info.writeUInt32BE(width); info.writeUInt32BE(height, 4); info[8] = 8; info[9] = rgba ? 6 : 2;
  const rows = pixels ?? (width < 40 && height < 40 ? Buffer.alloc((1 + width * 3) * height, 0) : Buffer.alloc(7, 0));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', info),
    chunk('tEXt', Buffer.from('test\0synthetic-hidden-metadata-marker')),
    ...(animation ? [chunk('acTL', Buffer.alloc(8))] : []), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

test('attachment admission requires explicit local paths, per-task consent and an attested image transport', () => {
  assert.deepEqual(validateImageAttachmentPaths(['ui/window.png', 'button.jpeg']), ['ui\\window.png', 'button.jpeg']);
  for (const path of ['../Outside.png', 'C:\\image.png', '\\\\server\\image.png', 'safe.png:secret', 'safe\\..\\image.jpg', 'con.png', '.gemini/cache.png', 'dir.\\file.png', 'file.svg']) {
    assert.throws(() => validateImageAttachmentPaths([path]), { code: 'PROVIDER_IMAGE_INPUT_INVALID' });
  }
  assert.throws(() => validateImageAttachmentPaths(['A.png', 'a.PNG']), { code: 'PROVIDER_IMAGE_INPUT_INVALID' });
  const request = { imageAttachments: [{ relativePath: 'example.png' }], backend: 'Gemini', permissionMode: 'read-only', capability: 'text-only', acceptAntigravityUsage: true };
  assert.throws(() => rejectUntilImageProviderVerified(request), { code: 'PROVIDER_IMAGE_CONSENT_REQUIRED' });
  assert.throws(() => rejectUntilImageProviderVerified({ ...request, acceptImageAttachments: true, commands: ['pwd'] }), { code: 'PROVIDER_IMAGE_SCOPE_UNSUPPORTED' });
  assert.throws(() => rejectUntilImageProviderVerified({ ...request, acceptImageAttachments: true }), { code: 'PROVIDER_IMAGE_PROFILE_UNVERIFIED' });
  assert.doesNotThrow(() => rejectUntilImageProviderVerified({ backend: 'Gemini', prompt: 'pure text' }));
});

const readerPath = process.env.DSH_TEST_IMAGE_READER;
const smallJpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQgJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCCiiivGP0I/9k=', 'base64');
test('Windows no-follow reader strips metadata, preserves order and rejects malformed or escaped inputs',
  { skip: process.platform !== 'win32' || !readerPath }, async t => {
    const temp = fs.realpathSync.native(os.tmpdir());
    const fixture = fs.mkdtempSync(path.join(temp, 'dsh-image-reader-'));
    t.after(() => {
      assert.equal(path.dirname(fixture), temp);
      assert.match(path.basename(fixture), /^dsh-image-reader-[a-z0-9]+$/i);
      fs.rmSync(fixture, { recursive: true, force: true });
    });
    const root = path.join(fixture, 'allowed'), outside = path.join(fixture, 'outside');
    fs.mkdirSync(root); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(root, 'first.png'), png());
    fs.writeFileSync(path.join(root, 'second.png'), png(3, 4));
    fs.writeFileSync(path.join(root, 'third.jpeg'), smallJpeg);
    fs.writeFileSync(path.join(root, 'oversize.png'), png(6000, 4));
    fs.writeFileSync(path.join(root, 'animated.png'), png(3, 4, true));
    fs.writeFileSync(path.join(root, 'misnamed.jpg'), png());
    fs.writeFileSync(path.join(outside, 'foreign.png'), png());
    const badCrc = png(); badCrc[badCrc.length - 1] ^= 1;
    fs.writeFileSync(path.join(root, 'bad-crc.png'), badCrc);
    fs.linkSync(path.join(outside, 'foreign.png'), path.join(root, 'hardlink.png'));
    fs.symlinkSync(outside, path.join(root, 'junction'), 'junction');
    const child=path.join(root,'game');
    fs.mkdirSync(child);
    fs.linkSync(path.join(root,'first.png'),path.join(child,'shared.png'));
    const [shared]=await readImageAttachments({root:child,linkRoot:root,paths:['shared.png'],readerPath});
    assert.deepEqual([shared.width,shared.height],[2,1]);
    await assert.rejects(readImageAttachments({root:child,paths:['shared.png'],readerPath}),{code:'PROVIDER_IMAGE_READ_REFUSED'});
    await assert.rejects(readImageAttachments({root:child,linkRoot:outside,paths:['shared.png'],readerPath}),{code:'PROVIDER_IMAGE_READ_REFUSED'});
    fs.mkdirSync(path.join(root,'.codex'));
    fs.linkSync(path.join(root,'first.png'),path.join(root,'.codex','protected.png'));
    await assert.rejects(readImageAttachments({root:child,linkRoot:root,paths:['shared.png'],readerPath}),{code:'PROVIDER_IMAGE_READ_REFUSED'});
    fs.unlinkSync(path.join(root,'.codex','protected.png'));
    const images = await readImageAttachments({ root, paths: ['second.png', 'third.jpeg', 'first.png'], readerPath });
    assert.deepEqual(images.map(image => [image.mimeType, image.width, image.height]), [['image/png', 3, 4], ['image/jpeg', 4, 3], ['image/png', 2, 1]]);
    assert.equal(images.some(image => image.bytes.includes('synthetic-hidden-metadata-marker')), false);
    for (const denied of ['misnamed.jpg', 'bad-crc.png', 'animated.png', 'hardlink.png', 'junction/foreign.png']) {
      await assert.rejects(readImageAttachments({ root, paths: [denied], readerPath }), { code: 'PROVIDER_IMAGE_READ_REFUSED' });
    }
    await assert.rejects(readImageAttachments({ root, paths:['oversize.png'], readerPath }), {code:'PROVIDER_IMAGE_INPUT_LIMIT'});
    fs.writeFileSync(path.join(root,'alpha.png'),png(2,1,false,Buffer.from([0,255,0,0,100,0,255,0,255]),true));
    const [alpha] = await readImageAttachments({root,paths:['alpha.png'],readerPath});
    assert.equal(alpha.bytes[25],6);
    assert.equal(alpha.resized,false);
  });

test('three noisy images fit the shared budget in either order, leaving small images unchanged',
  { skip: process.platform !== 'win32' || !readerPath }, async t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'dsh-image-fit-'));
    t.after(() => fs.rmSync(root, {recursive:true,force:true}));
    const w=1600,h=1000,stride=1+3*w;
    const rows=randomBytes(stride*h);
    for(let i=0;i<h;i++)rows[i*stride]=0;
    const bytes=png(w,h,false,rows);
    const files=['one.png','two.png','three.png'];
    for(const file of files)fs.writeFileSync(path.join(root,file),bytes);
    fs.writeFileSync(path.join(root,'small.png'),png());
    const full = await readImageAttachments({root,paths:files.slice(0,2),readerPath});
    assert.ok(full.every(i=>!i.resized && i.width===w && i.height===h));
    for(const paths of [files,['small.png',...files].reverse()]){
      const result=await readImageAttachments({root,paths,readerPath});
      assert.equal(result.length,paths.length);
      assert.ok(result.reduce((n,i)=>n+i.bytes.length,0)<=12*1024*1024);
      assert.ok(result.slice(0,3).some(i=>i.resized && i.width<w && i.height<h));
      if(paths.length===4)assert.deepEqual([result[3].width,result[3].height,result[3].resized],[2,1,false]);
    }
    assert.deepEqual(fs.readFileSync(path.join(root,files[0])),bytes);
  });
