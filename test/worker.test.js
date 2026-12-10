import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';

// In-memory stand-in for an R2 bucket, multipart included.
function fakeBucket() {
  const store = new Map(), uploads = new Map();
  const obj = (key, v) => ({ key, size: v.data.length, httpEtag: `"${key.length}-${v.data.length}"`, httpMetadata: v.meta || {} });
  const withBody = (key, v, data) => ({
    ...obj(key, v),
    body: new Blob([data]).stream(),
    json: async () => JSON.parse(new TextDecoder().decode(data)),
  });
  const bytes = async b => (typeof b === 'string' ? new TextEncoder().encode(b) : new Uint8Array(b instanceof ArrayBuffer ? b : await new Response(b).arrayBuffer()));
  return {
    store,
    async head(key) { const v = store.get(key); return v ? obj(key, v) : null; },
    async get(key, opts) {
      const v = store.get(key); if (!v) return null;
      const r = opts && opts.range;
      const data = r ? v.data.subarray(r.offset, r.offset + r.length) : v.data;
      return withBody(key, v, data);
    },
    async put(key, b, o = {}) { store.set(key, { data: await bytes(b), meta: o.httpMetadata }); },
    async delete(key) { store.delete(key); },
    async createMultipartUpload(key, o = {}) {
      const uploadId = 'up' + uploads.size;
      uploads.set(uploadId, { key, meta: o.httpMetadata, parts: new Map() });
      return { uploadId, key };
    },
    resumeMultipartUpload(key, uploadId) {
      const u = uploads.get(uploadId);
      return {
        async uploadPart(n, b) { if (!u) throw new Error('no upload'); u.parts.set(n, await bytes(b)); return { partNumber: n, etag: 'e' + n }; },
        async complete(parts) {
          const chunks = parts.map(p => u.parts.get(p.partNumber));
          const data = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
          let o = 0; for (const c of chunks) { data.set(c, o); o += c.length; }
          store.set(key, { data, meta: u.meta }); uploads.delete(uploadId);
          return obj(key, store.get(key));
        },
        async abort() { uploads.delete(uploadId); },
      };
    },
  };
}

const fakeAssets = {
  async fetch(req) {
    const p = new URL(req.url).pathname;
    const files = { '/satty.html': '<!doctype html>satty', '/admin.html': '<!doctype html>admin', '/robots.txt': 'x' };
    return files[p] ? new Response(files[p], { headers: { 'Content-Type': 'text/html' } }) : new Response('nope', { status: 404 });
  },
};

const VIEW = 'view-key-123', ADMIN = 'admin-key-456';
function setup(extra = {}) {
  const env = { BUCKET: fakeBucket(), ASSETS: fakeAssets, VIEW_KEY: VIEW, ADMIN_KEY: ADMIN, DOMAIN: 'satty-bday.com', ...extra };
  const call = (path, init) => worker.fetch(new Request('https://satty-bday.com' + path, init), env);
  const post = (path, data) => call(path, { method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } });
  return { env, call, post };
}
const VIDEO = new Uint8Array(1000).map((_, i) => i % 251);
async function seed(env, files = ['aaaaaaaaaaaa.mp4']) {
  for (const f of files) await env.BUCKET.put('v/' + f, VIDEO, { httpMetadata: { contentType: 'video/mp4' } });
  await env.BUCKET.put('manifest.json', JSON.stringify({ v: 1, items: files.map(f => ({ file: f, bytes: VIDEO.length, type: 'video/mp4' })) }));
}

test('wrong keys and unknown paths → 404', async () => {
  const { call, env } = setup(); await seed(env);
  for (const p of ['/for-satty/nope', '/api/nope/manifest', '/v/nope/aaaaaaaaaaaa.mp4', '/admin/nope', '/api/admin/nope/list',
    `/admin/${VIEW}`, `/for-satty/${ADMIN}`, '/', '/satty.html', '/admin.html', '/SATTY.HTML', '/nothing', `/v/${VIEW}/missing00000.mp4`, `/v/${VIEW}/..%2Fmanifest.json`]) {
    assert.equal((await call(p)).status, 404, p);
  }
});

test('missing secrets → 404', async () => {
  const { call } = setup({ VIEW_KEY: undefined, ADMIN_KEY: '' });
  for (const p of ['/for-satty/undefined', '/for-satty/', '/api/undefined/manifest', '/admin/', '/api/admin//list', '/api/admin/undefined/list']) {
    assert.equal((await call(p)).status, 404, p);
  }
});

test('viewer page and manifest', async () => {
  const { call, env } = setup(); await seed(env, ['aaaaaaaaaaaa.mp4', 'bbbbbbbbbbbb.mov']);
  const pg = await call(`/for-satty/${VIEW}`);
  assert.equal(pg.status, 200); assert.equal(pg.headers.get('Cache-Control'), 'no-cache'); assert.match(await pg.text(), /satty/);
  const r = await call(`/api/${VIEW}/manifest`);
  assert.equal(r.status, 200); assert.equal(r.headers.get('Cache-Control'), 'no-store');
  const { items } = await r.json();
  assert.deepEqual(items.map(x => [x.n, x.file]), [[1, 'aaaaaaaaaaaa.mp4'], [2, 'bbbbbbbbbbbb.mov']]);
  assert.equal((await call(`/admin/${ADMIN}`)).status, 200);
  assert.equal((await call('/robots.txt')).status, 200);
});

test('video: full, Range, HEAD, bad range', async () => {
  const { call, env } = setup(); await seed(env);
  const url = `/v/${VIEW}/aaaaaaaaaaaa.mp4`;
  const full = await call(url);
  assert.equal(full.status, 200); assert.equal(full.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(full.headers.get('Cache-Control'), 'private, max-age=31536000, immutable');
  assert.ok(full.headers.get('ETag')); assert.equal((await full.arrayBuffer()).byteLength, 1000);

  const cases = [['bytes=0-99', 0, 99], ['bytes=900-', 900, 999], ['bytes=-100', 900, 999], ['bytes=990-5000', 990, 999]];
  for (const [range, a, b] of cases) {
    const r = await call(url, { headers: { Range: range } });
    assert.equal(r.status, 206, range);
    assert.equal(r.headers.get('Content-Range'), `bytes ${a}-${b}/1000`);
    const got = new Uint8Array(await r.arrayBuffer());
    assert.equal(got.length, b - a + 1); assert.equal(got[0], VIDEO[a]);
  }

  const h = await call(url, { method: 'HEAD', headers: { Range: 'bytes=0-9' } });
  assert.equal(h.status, 206); assert.equal(h.body, null); assert.equal(h.headers.get('Content-Length'), '10');
  const h2 = await call(url, { method: 'HEAD' });
  assert.equal(h2.status, 200); assert.equal(h2.body, null); assert.equal(h2.headers.get('Content-Length'), '1000');

  for (const range of ['bytes=1000-', 'bytes=50-10', 'bytes=0-1,5-9', 'items=0-1', 'bytes=-0', 'bytes=-']) {
    const r = await call(url, { headers: { Range: range } });
    assert.equal(r.status, 416, range); assert.equal(r.headers.get('Content-Range'), 'bytes */1000');
  }
  const mov = await (async () => { await env.BUCKET.put('v/cccccccccccc.mov', VIDEO); return call(`/v/${VIEW}/cccccccccccc.mov`, { method: 'HEAD' }); })();
  assert.equal(mov.headers.get('Content-Type'), 'video/quicktime');
});

test('upload start / part / complete appends an item', async () => {
  const { call, post, env } = setup(); await seed(env);
  const s = await post(`/api/admin/${ADMIN}/upload/start`, { name: 'IMG_0001.MOV', size: 12, type: 'video/quicktime' });
  assert.equal(s.status, 200);
  const { file, uploadId, partSize } = await s.json();
  assert.match(file, /^[a-z0-9]+\.mov$/); assert.equal(partSize, 50 * 1024 * 1024);
  const parts = [];
  for (const [i, chunk] of [[1, 'hello '], [2, 'satty!']]) {
    const r = await call(`/api/admin/${ADMIN}/upload/part?file=${file}&uploadId=${uploadId}&part=${i}`, { method: 'PUT', body: chunk });
    assert.equal(r.status, 200); parts.push({ partNumber: i, etag: (await r.json()).etag });
  }
  const c = await post(`/api/admin/${ADMIN}/upload/complete`, { file, uploadId, parts: parts.reverse() });
  assert.equal(c.status, 200);
  const items = (await (await call(`/api/admin/${ADMIN}/list`)).json()).items;
  assert.equal(items.length, 2);
  assert.deepEqual(items[1], { n: 2, file, bytes: 12, type: 'video/quicktime' });
  const v = await call(`/v/${VIEW}/${file}`);
  assert.equal(await v.text(), 'hello satty!');

  assert.equal((await post(`/api/admin/${ADMIN}/upload/start`, { name: 'notes.txt', size: 5, type: 'text/plain' })).status, 400);
  const s2 = await (await post(`/api/admin/${ADMIN}/upload/start`, { name: 'x.mp4', size: 5, type: 'video/mp4' })).json();
  assert.equal((await post(`/api/admin/${ADMIN}/upload/abort`, { file: s2.file, uploadId: s2.uploadId })).status, 200);
});

test('list shows links; move and delete update the manifest', async () => {
  const { call, post, env } = setup();
  const files = ['aaaaaaaaaaaa.mp4', 'bbbbbbbbbbbb.mp4', 'cccccccccccc.mp4'];
  await seed(env, files);
  const list = await (await call(`/api/admin/${ADMIN}/list`)).json();
  assert.equal(list.view, `https://satty-bday.com/for-satty/${VIEW}`);
  assert.equal(list.prep, `https://satty-bday.com/for-satty/${VIEW}?prep`);

  let r = await (await post(`/api/admin/${ADMIN}/move`, { from: 3, to: 1 })).json();
  assert.deepEqual(r.items.map(x => x.file), [files[2], files[0], files[1]]);
  assert.equal((await post(`/api/admin/${ADMIN}/move`, { from: 0, to: 1 })).status, 400);

  r = await (await post(`/api/admin/${ADMIN}/delete`, { n: 2 })).json();
  assert.deepEqual(r.items.map(x => [x.n, x.file]), [[1, files[2]], [2, files[1]]]);
  assert.equal(env.BUCKET.store.has('v/' + files[0]), false);
  const m = await (await call(`/api/${VIEW}/manifest`)).json();
  assert.equal(m.items.length, 2);
  assert.equal((await post(`/api/admin/${ADMIN}/delete`, { n: 9 })).status, 400);
});
