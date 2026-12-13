// scripts/uploadtest.js - exercises the REAL chunked uploader in services/twitterClient.js against a fake X upload endpoint
// (no network, no npm install needed):   node scripts/uploadtest.js
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

let inflight = 0, peak = 0;
const calls = [];
let failFirstTryOfSegment = null;
const attempts = {};
const fakeAxios = {
  async post(url, body, opts = {}) {
    const p = (opts && opts.params) || {};
    if (p.command === 'INIT') { calls.push('INIT'); return { data: { media_id_string: '777' } }; }
    if (p.command === 'FINALIZE') { calls.push('FINALIZE'); return { data: {} }; }
    // APPEND (multipart)
    const idx = Number(body._fields.segment_index);
    inflight++; peak = Math.max(peak, inflight);
    await new Promise((r) => setTimeout(r, 15 + (idx % 3) * 5));   // uneven delays: segments finish out of order
    inflight--;
    attempts[idx] = (attempts[idx] || 0) + 1;
    if (idx === failFirstTryOfSegment && attempts[idx] === 1) { const e = new Error('boom'); e.response = { status: 503 }; throw e; }
    if (idx === 99) { const e = new Error('forbidden'); e.response = { status: 403 }; throw e; }
    calls.push(`APPEND:${idx}:${body._bytes}`);
    return { data: {} };
  },
  async get() { return { data: { processing_info: { state: 'succeeded' } } }; }
};
class FakeForm {
  constructor() { this._fields = {}; this._bytes = 0; }
  append(k, v) { if (Buffer.isBuffer(v)) this._bytes = v.length; else this._fields[k] = v; }
  getHeaders() { return {}; }
}
const orig = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'axios') return fakeAxios;
  if (req === 'form-data') return FakeForm;
  if (req === 'agent-twitter-client') return {};
  return orig.call(this, req, ...rest);
};
const TwitterClient = require('../services/twitterClient');

(async () => {
  const size = 4 * 1024 * 1024 * 5 + 123456;                    // 5 full chunks + a partial one = 6 segments
  const file = path.join(os.tmpdir(), 'uploadtest.bin');
  fs.writeFileSync(file, Buffer.alloc(size, 7));
  const client = new TwitterClient('a'.repeat(40), 'b'.repeat(32), '18ce55aaaaa', '');

  let last = 0; const seen = [];
  failFirstTryOfSegment = 2;
  const id = await client.uploadMediaChunked(file, (p) => { seen.push(p); last = p; });
  assert.strictEqual(id, '777');
  const appended = calls.filter((c) => c.startsWith('APPEND')).map((c) => c.split(':'));
  assert.strictEqual(appended.length, 6, 'all 6 segments were sent exactly once successfully');
  assert.deepStrictEqual(appended.map((a) => a[1]).sort(), ['0', '1', '2', '3', '4', '5'], 'every segment index was sent');
  assert.strictEqual(appended.reduce((n, a) => n + Number(a[2]), 0), size, 'the segment sizes add up to the whole file');
  assert.ok(peak > 1 && peak <= 4, `segments are sent in parallel (peak ${peak} at once, max 4)`);
  assert.strictEqual(attempts[2], 2, 'a failed (503) segment was retried');
  assert.ok(calls[0] === 'INIT' && calls[calls.length - 1] === 'FINALIZE', 'INIT first, FINALIZE last');
  assert.ok(last === 99 || last >= 95, 'progress reaches the end');
  assert.ok(seen.every((v, i) => i === 0 || v >= seen[i - 1]), 'progress never goes backwards');

  // an auth error is NOT retried and stops the upload
  calls.length = 0; Object.keys(attempts).forEach((k) => delete attempts[k]); failFirstTryOfSegment = null;
  const bigger = path.join(os.tmpdir(), 'uploadtest2.bin');
  fs.writeFileSync(bigger, Buffer.alloc(4 * 1024 * 1024 * 100 + 10, 1));   // 101 segments, segment 99 returns 403
  await assert.rejects(() => client.uploadMediaChunked(bigger, () => {}), /X rejected|403|forbidden/i);
  assert.strictEqual(attempts[99], 1, 'a 403 is not retried');
  fs.unlinkSync(file); fs.unlinkSync(bigger);
  console.log(`Upload tests passed (peak parallel segments: ${peak}).`);
})().catch((e) => { console.error('UPLOAD TEST FAILED:', e.message); process.exit(1); });
