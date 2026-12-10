// Satty's birthday videos: one Worker in front of an R2 bucket and the static files in public/.
// No runtime dependencies. Every unknown path, wrong key or missing secret answers 404.

const MANIFEST = 'manifest.json';
const PART_SIZE = 50 * 1024 * 1024;          // 50 MiB multipart parts
const FILE_RE = /^[a-z0-9]{8,64}\.[a-z0-9]{1,8}$/;
const VIDEO_EXTS = new Set(['mov', 'mp4', 'm4v', 'webm', 'mkv', 'avi', '3gp', 'hevc']);
const TYPES = { mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/x-m4v', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo', '3gp': 'video/3gpp' };
const EXT_OF_TYPE = { 'video/quicktime': 'mov', 'video/mp4': 'mp4', 'video/x-m4v': 'm4v', 'video/webm': 'webm', 'video/3gpp': '3gp' };
const VIDEO_CACHE = 'private, max-age=31536000, immutable';

const notFound = () => new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const bad = msg => json({ error: msg }, 400);

function sameKey(given, secret) {
  if (typeof secret !== 'string' || !secret || typeof given !== 'string') return false;
  const a = new TextEncoder().encode(given), b = new TextEncoder().encode(secret);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a[i] || 0) ^ b[i];
  return diff === 0;
}

const typeOf = file => TYPES[file.split('.').pop()] || 'application/octet-stream';

async function readManifest(env) {
  const o = await env.BUCKET.get(MANIFEST);
  if (!o) return { v: 1, items: [] };
  const m = await o.json();
  return m && Array.isArray(m.items) ? m : { v: 1, items: [] };
}
const writeManifest = (env, m) => env.BUCKET.put(MANIFEST, JSON.stringify({ v: 1, items: m.items }), { httpMetadata: { contentType: 'application/json' } });
const numbered = m => m.items.map((it, i) => ({ n: i + 1, file: it.file, bytes: it.bytes, type: it.type }));

async function body(request) {
  try { const b = await request.json(); return b && typeof b === 'object' ? b : null; } catch { return null; }
}

// One page (from public/), with the given caching. Logged as a page view: path with the key hidden, and country.
async function page(request, env, name, cache, logPath) {
  const r = await env.ASSETS.fetch(new Request(new URL('/' + name, request.url)));
  if (!r.ok) return notFound();
  const url = new URL(request.url);
  console.log(`view ${logPath}${url.searchParams.has('prep') ? '?prep' : ''} ${(request.cf && request.cf.country) || '-'}`);
  const h = new Headers(r.headers);
  h.set('Content-Type', 'text/html; charset=utf-8');
  h.set('Cache-Control', cache);
  h.set('X-Robots-Tag', 'noindex, nofollow');
  h.set('Referrer-Policy', 'no-referrer');
  h.set('X-Content-Type-Options', 'nosniff');
  h.delete('ETag');
  return new Response(request.method === 'HEAD' ? null : r.body, { status: 200, headers: h });
}

// Parses a single "bytes=" range against size. Returns {start, end} or null if it cannot be served.
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || size <= 0 || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') {
    const n = Number(m[2]); if (!(n > 0)) return null;
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    if (start >= size || end < start) return null;
  }
  return { start, end };
}

async function video(request, env, file) {
  if (!FILE_RE.test(file)) return notFound();
  const key = 'v/' + file;
  const head = await env.BUCKET.head(key);
  if (!head) return notFound();
  const size = head.size;
  const h = new Headers({
    'Accept-Ranges': 'bytes',
    'ETag': head.httpEtag,
    'Content-Type': (head.httpMetadata && head.httpMetadata.contentType) || typeOf(file),
    'Cache-Control': VIDEO_CACHE,
  });
  const rangeHeader = request.headers.get('Range');
  if (!rangeHeader) {
    const inm = request.headers.get('If-None-Match');
    if (inm && inm.split(',').some(t => t.trim() === head.httpEtag)) return new Response(null, { status: 304, headers: h });
    h.set('Content-Length', String(size));
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers: h });
    const o = await env.BUCKET.get(key);
    if (!o) return notFound();
    return new Response(o.body, { status: 200, headers: h });
  }
  const r = parseRange(rangeHeader, size);
  if (!r) {
    h.set('Content-Range', `bytes */${size}`);
    return new Response(null, { status: 416, headers: h });
  }
  const length = r.end - r.start + 1;
  h.set('Content-Range', `bytes ${r.start}-${r.end}/${size}`);
  h.set('Content-Length', String(length));
  if (request.method === 'HEAD') return new Response(null, { status: 206, headers: h });
  const o = await env.BUCKET.get(key, { range: { offset: r.start, length } });
  if (!o) return notFound();
  return new Response(o.body, { status: 206, headers: h });
}

function randomId() {
  const b = crypto.getRandomValues(new Uint8Array(10));
  return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
}

async function admin(request, env, url, action) {
  const method = request.method;

  if (action === 'list' && method === 'GET') {
    const m = await readManifest(env);
    const view = env.VIEW_KEY ? `https://${env.DOMAIN || url.host}/for-satty/${encodeURIComponent(env.VIEW_KEY)}` : null;
    return json({ items: numbered(m), view, prep: view && view + '?prep' });
  }

  if (action === 'upload/part' && method === 'PUT') {
    const file = url.searchParams.get('file') || '', uploadId = url.searchParams.get('uploadId') || '';
    const part = Number(url.searchParams.get('part'));
    if (!FILE_RE.test(file) || !uploadId || !Number.isInteger(part) || part < 1 || part > 10000) return bad('bad part');
    if (!request.body) return bad('empty part');
    const data = request.headers.get('Content-Length') ? request.body : await request.arrayBuffer();
    const up = await env.BUCKET.resumeMultipartUpload('v/' + file, uploadId).uploadPart(part, data);
    return json({ part, etag: up.etag });
  }

  if (method !== 'POST') return notFound();
  const b = await body(request);
  if (!b) return bad('bad json');

  if (action === 'upload/start') {
    const name = String(b.name || ''), size = Number(b.size), type = String(b.type || '').toLowerCase();
    const m = /\.([a-z0-9]{1,8})$/i.exec(name);
    const ext = m ? m[1].toLowerCase() : EXT_OF_TYPE[type] || '';
    if (!(size > 0)) return bad('bad size');
    if (!type.startsWith('video/') && !VIDEO_EXTS.has(ext)) return bad('video only');
    const file = randomId() + '.' + (ext || 'mp4');
    const contentType = type.startsWith('video/') ? type : typeOf(file);
    const mpu = await env.BUCKET.createMultipartUpload('v/' + file, { httpMetadata: { contentType } });
    return json({ file, uploadId: mpu.uploadId, partSize: PART_SIZE });
  }

  if (action === 'upload/complete') {
    const { file, uploadId, parts } = b;
    if (!FILE_RE.test(file || '') || !uploadId || !Array.isArray(parts) || !parts.length) return bad('bad complete');
    const list = parts.map(p => ({ partNumber: Number(p.partNumber), etag: String(p.etag) })).sort((x, y) => x.partNumber - y.partNumber);
    const obj = await env.BUCKET.resumeMultipartUpload('v/' + file, uploadId).complete(list);
    const m = await readManifest(env);
    if (!m.items.some(it => it.file === file)) {
      m.items.push({ file, bytes: obj.size, type: (obj.httpMetadata && obj.httpMetadata.contentType) || typeOf(file) });
      await writeManifest(env, m);
    }
    return json({ items: numbered(m) });
  }

  if (action === 'upload/abort') {
    const { file, uploadId } = b;
    if (!FILE_RE.test(file || '') || !uploadId) return bad('bad abort');
    try { await env.BUCKET.resumeMultipartUpload('v/' + file, uploadId).abort(); } catch { /* already gone */ }
    return json({ ok: true });
  }

  if (action === 'move') {
    const m = await readManifest(env), len = m.items.length;
    const from = Number(b.from), to = Number(b.to);
    if (![from, to].every(x => Number.isInteger(x) && x >= 1 && x <= len)) return bad('bad move');
    const [it] = m.items.splice(from - 1, 1);
    m.items.splice(to - 1, 0, it);
    await writeManifest(env, m);
    return json({ items: numbered(m) });
  }

  if (action === 'delete') {
    const m = await readManifest(env), n = Number(b.n);
    if (!Number.isInteger(n) || n < 1 || n > m.items.length) return bad('bad n');
    const [it] = m.items.splice(n - 1, 1);
    await writeManifest(env, m);
    await env.BUCKET.delete('v/' + it.file);
    return json({ items: numbered(m) });
  }

  return notFound();
}

async function handle(request, env) {
  const url = new URL(request.url);
  const method = request.method;
  let path;
  try { path = decodeURIComponent(url.pathname); } catch { return notFound(); }
  const seg = url.pathname.split('/').slice(1).map(s => { try { return decodeURIComponent(s); } catch { return '\0'; } });
  const read = method === 'GET' || method === 'HEAD';

  // Viewer
  if (seg[0] === 'for-satty' && seg.length === 2 && read) {
    return sameKey(seg[1], env.VIEW_KEY) ? page(request, env, 'satty.html', 'no-cache', '/for-satty/*') : notFound();
  }
  if (seg[0] === 'api' && seg.length === 3 && seg[2] === 'manifest' && method === 'GET') {
    if (!sameKey(seg[1], env.VIEW_KEY)) return notFound();
    return json({ items: numbered(await readManifest(env)) });
  }
  if (seg[0] === 'v' && seg.length === 3 && read) {
    return sameKey(seg[1], env.VIEW_KEY) ? video(request, env, seg[2]) : notFound();
  }

  // Admin
  if (seg[0] === 'admin' && seg.length === 2 && read) {
    return sameKey(seg[1], env.ADMIN_KEY) ? page(request, env, 'admin.html', 'no-store', '/admin/*') : notFound();
  }
  if (seg[0] === 'api' && seg[1] === 'admin' && seg.length >= 4) {
    if (!sameKey(seg[2], env.ADMIN_KEY)) return notFound();
    return admin(request, env, url, seg.slice(3).join('/'));
  }

  // Other static files; pages are only reachable through the keyed routes above.
  if (path.toLowerCase().includes('.html') || seg[0] === 'api' || !read) return notFound();
  const r = await env.ASSETS.fetch(request);
  return r.status === 404 ? notFound() : r;
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (e) {
      console.log('error ' + (e && e.message));
      return json({ error: 'server error' }, 500);
    }
  },
};
