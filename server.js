// RA Gigs – zero-dependency server (Node 18+).
// Serves the UI, proxies artist search to ra.co, stores the shared artist list,
// and keeps a cache of every artist's upcoming gigs that it refreshes slowly in the background.
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const RA_ENDPOINT = process.env.RA_ENDPOINT || 'https://ra.co/graphql';
const DATA = process.env.DATA_FILE || path.join(__dirname, 'artists.json');
const GIGS_FILE = path.join(path.dirname(DATA), 'gigs.json');
const UP_URL = process.env.UPSTASH_REDIS_REST_URL;
const UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const PASSWORD = process.env.PASSWORD; // optional shared password, any username works
const REFRESH_KEY = process.env.REFRESH_KEY; // optional key so a scheduler can call /api/refresh without the password
const STALE_MS = 12 * 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- storage: Upstash Redis when configured, otherwise local files ---------- */
async function load(key, file, fallback) {
  if (UP_URL && UP_TOKEN) {
    const r = await fetch(UP_URL + '/get/' + key, { headers: { Authorization: 'Bearer ' + UP_TOKEN } });
    if (!r.ok) throw new Error('Upstash ' + r.status);
    const j = await r.json();
    return j.result || fallback;
  }
  try { return fs.readFileSync(file, 'utf8'); } catch { return fallback; }
}
async function save(key, file, json) {
  if (UP_URL && UP_TOKEN) {
    const r = await fetch(UP_URL + '/set/' + key, { method: 'POST', headers: { Authorization: 'Bearer ' + UP_TOKEN }, body: json });
    if (!r.ok) throw new Error('Upstash ' + r.status);
    return;
  }
  fs.writeFileSync(file, json);
}
const loadList = () => load('artists', DATA, '[]');
const saveList = (json) => save('artists', DATA, json);

/* ---------- wishlist / tickets marks: { eventId: { s: 'wish' | 'bought', d: 'YYYY-MM-DD' } } ---------- */
const MARKS_FILE = path.join(path.dirname(DATA), 'marks.json');
let marksLock = Promise.resolve();
const withLock = (fn) => { const p = marksLock.then(fn); marksLock = p.catch(() => {}); return p; };
async function loadMarks() {
  const raw = await load('marks', MARKS_FILE, '{}'); // errors propagate so a failed read never overwrites saved marks
  try { const m = JSON.parse(raw); return m && typeof m === 'object' && !Array.isArray(m) ? m : {}; } catch { return {}; }
}

/* ---------- talking to RA ---------- */
const RA_HEADERS = {
  'Content-Type': 'application/json',
  Referer: 'https://ra.co/',
  Origin: 'https://ra.co',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
};
async function ra(query, variables) {
  const r = await fetch(RA_ENDPOINT, { method: 'POST', headers: RA_HEADERS, body: JSON.stringify({ query, variables }) });
  const text = await r.text();
  let j = {};
  try { j = JSON.parse(text); } catch {}
  if (!r.ok || j.errors) throw new Error((j.errors && j.errors[0] && j.errors[0].message) || 'HTTP ' + r.status);
  return j.data;
}
async function raRetry(q, v) {
  try { return await ra(q, v); } catch { await sleep(1500); return ra(q, v); }
}

const FIELDS = 'id title date startTime contentUrl venue{name area{name country{name urlCode}}}';
// the flyer field is not guaranteed by RA's schema: try each option, then fall back to no image
const FLYER_OPTS = [' flyerFront images{filename}', ' images{filename}', ' flyerFront', ''];
let flyerIdx = 0, flyerNote = '';
const evQuery = (t) => `query A($id:ID!){artist(id:$id){events(limit:50,type:${t}){${FIELDS}${FLYER_OPTS[flyerIdx]}}}}`;
const cutoff = () => new Date(Date.now() - 864e5).toISOString().slice(0, 10);
// RA serves flyers through imgproxy; ask for a small version so the phone does not download the 1400px original
function flyerThumb(e) {
  let u = e.flyerFront || (Array.isArray(e.images) && e.images[0] && e.images[0].filename) || '';
  if (!u) return '';
  if (!/^https?:\/\//.test(u)) u = 'https://images.ra.co/' + String(u).replace(/^\/+/, '');
  if (/^https:\/\/images\.ra\.co\//.test(u)) return 'https://imgproxy.ra.co/_/quality:66/w:200/rt:fill/' + Buffer.from(u).toString('base64');
  return /^https:\/\//.test(u) ? u : '';
}
function compact(e) {
  const area = e.venue && e.venue.area;
  const country = area && area.country;
  return {
    id: e.id,
    date: String(e.date || '').slice(0, 10),
    title: e.title,
    url: e.contentUrl ? 'https://ra.co' + e.contentUrl : '',
    venue: e.venue ? e.venue.name : '',
    city: area ? area.name : '',
    country: country ? country.name : '',
    cc: country ? country.urlCode : '',
    pic: flyerThumb(e),
  };
}
async function fetchArtistEvents(id) {
  const seen = new Map();
  let ok = false, firstErr;
  for (const t of ['FROMDATE', 'LATEST']) {
    try {
      let d;
      for (;;) {
        try { d = await raRetry(evQuery(t), { id }); break; }
        catch (err) {
          if (flyerIdx < FLYER_OPTS.length - 1 && /Cannot query|field|flyer|images/i.test(err.message)) { flyerNote = (flyerNote ? flyerNote + ' | ' : '') + FLYER_OPTS[flyerIdx].trim() + ': ' + err.message; flyerIdx++; }
          else throw err;
        }
      }
      if (!d.artist) throw new Error('artist ' + id + ' not found');
      ok = true;
      for (const e of d.artist.events || []) if (!seen.has(e.id)) seen.set(e.id, e);
    } catch (e) { firstErr = firstErr || e; }
    await sleep(500);
  }
  if (!ok) throw firstErr;
  const min = cutoff();
  return [...seen.values()].map(compact).filter((g) => g.date >= min);
}

/* ---------- gig cache + background refresh ---------- */
let cache = null; // { updatedAt, gigs: {artistId: [gig]}, errors: {artistId: text} }
let running = false, runMode = null, queued = null, lastRun = 0;

async function getCache() {
  if (!cache) {
    try { cache = JSON.parse(await load('gigs', GIGS_FILE, 'null')); } catch { cache = null; }
    if (!cache || typeof cache !== 'object') cache = { updatedAt: 0, gigs: {}, errors: {} };
    cache.gigs = cache.gigs || {};
    cache.errors = cache.errors || {};
  }
  return cache;
}

// mode 'all' re-fetches every artist, 'missing' only artists that have no cached gigs yet.
async function refresh(mode) {
  if (running) {
    if (mode === 'all' && runMode === 'all') return;
    queued = queued === 'all' || mode === 'all' ? 'all' : 'missing';
    return;
  }
  running = true; runMode = mode; lastRun = Date.now();
  try {
    const artists = JSON.parse(await loadList());
    const c = await getCache();
    const ids = new Set(artists.map((a) => String(a.id)));
    for (const k of Object.keys(c.gigs)) if (!ids.has(k)) delete c.gigs[k];
    for (const k of Object.keys(c.errors)) if (!ids.has(k)) delete c.errors[k];
    if (mode === 'all') c.errors = {};
    let okCount = 0;
    for (const a of artists) {
      const id = String(a.id);
      if (mode === 'missing' && c.gigs[id]) continue;
      try { c.gigs[id] = await fetchArtistEvents(id); delete c.errors[id]; okCount++; }
      catch (e) { c.errors[id] = a.name + ': ' + e.message; }
      await sleep(600);
    }
    if (mode === 'all' && okCount > 0) { c.updatedAt = Date.now(); c.v = 4; }
    if (!c.updatedAt && okCount > 0) c.updatedAt = Date.now();
    await save('gigs', GIGS_FILE, JSON.stringify(c));
  } catch (e) {
    console.log('refresh failed:', e.message);
  } finally {
    running = false; runMode = null;
    if (queued) { const m = queued; queued = null; refresh(m); }
  }
}

// While the server is awake, refresh by itself when the data is old.
setInterval(async () => {
  try {
    const c = await getCache();
    if (!running && Date.now() - c.updatedAt > STALE_MS && Date.now() - lastRun > 10 * 60 * 1000) refresh('all');
  } catch {}
}, 30 * 60 * 1000).unref();

/* ---------- DJ sets from Mixcloud (open API, no key needed to read) ---------- */
const MIXCLOUD = process.env.MIXCLOUD_ENDPOINT || 'https://api.mixcloud.com';
const SETS_FILE = path.join(path.dirname(DATA), 'sets.json');
const MIN_SET_SECONDS = 30 * 60;
const norm = (s) => ' ' + String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
async function mixcloud(url, tries = 2) {
  const r = await fetch(url, { headers: { 'User-Agent': 'ra-gigs/1.0' } });
  const j = await r.json().catch(() => ({}));
  if (r.status === 403 && tries > 1) { await sleep(Math.min(20, Number(j.retry_after || (j.error && j.error.retry_after)) || 5) * 1000); return mixcloud(url, tries - 1); }
  if (!r.ok || j.error) throw new Error((j.error && j.error.message) || 'Mixcloud HTTP ' + r.status);
  return j;
}
// Sets that mention the artist (title, uploader or tags) and last 30 minutes or more.
async function fetchArtistSets(name) {
  const want = norm(name), out = new Map();
  let url = `${MIXCLOUD}/search/?type=cloudcast&limit=50&q=${encodeURIComponent(name)}`;
  for (let page = 0; page < 3 && url; page++) {
    const j = await mixcloud(url);
    for (const c of j.data || []) {
      const len = Number(c.audio_length) || 0;
      if (len < MIN_SET_SECONDS || !c.key || !c.created_time) continue;
      const hay = norm([c.name, c.user && (c.user.name || c.user.username), ...(c.tags || []).map((t) => t.name)].join(' | '));
      if (!hay.includes(want)) continue;
      out.set(c.key, { key: c.key, url: c.url, title: c.name, by: c.user ? c.user.name || c.user.username : '', date: String(c.created_time).slice(0, 10), len, plays: c.play_count || 0, pic: (c.pictures && (c.pictures.medium || c.pictures.small || c.pictures.thumbnail)) || '' });
    }
    url = (j.paging && j.paging.next) || '';
    await sleep(500);
  }
  return [...out.values()];
}

/* ---------- SoundCloud (official OAuth API when configured, with automatic public web fallback) ---------- */
const SC_ID = process.env.SOUNDCLOUD_CLIENT_ID, SC_SECRET = process.env.SOUNDCLOUD_CLIENT_SECRET;
const SC_TOKEN_URL = process.env.SOUNDCLOUD_TOKEN_URL || 'https://secure.soundcloud.com/oauth/token';
const SC_API = process.env.SOUNDCLOUD_API || 'https://api.soundcloud.com';
const SC_V2 = process.env.SOUNDCLOUD_V2 || 'https://api-v2.soundcloud.com';
const scOAuthOn = () => !!(SC_ID && SC_SECRET);
let scToken = null, scExp = 0;
async function scAuth() {
  if (scToken && Date.now() < scExp - 60000) return scToken;
  const r = await fetch(SC_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json; charset=utf-8', Authorization: 'Basic ' + Buffer.from(SC_ID + ':' + SC_SECRET).toString('base64') },
    body: 'grant_type=client_credentials',
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('SoundCloud login failed (HTTP ' + r.status + ')');
  scToken = j.access_token; scExp = Date.now() + (Number(j.expires_in) || 3600) * 1000;
  return scToken;
}
async function scGet(url, tries = 2) {
  const r = await fetch(url, { headers: { Authorization: 'OAuth ' + (await scAuth()), Accept: 'application/json; charset=utf-8' } });
  if (r.status === 401 && tries > 1) { scToken = null; return scGet(url, tries - 1); }
  if (r.status === 429) throw new Error('SoundCloud is rate limiting (HTTP 429)');
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error('SoundCloud HTTP ' + r.status);
  return j;
}

// Public SoundCloud web client_id discovery (fallback so SoundCloud works without OAuth keys too)
let scPubId = process.env.SOUNDCLOUD_PUBLIC_CLIENT_ID || null, scPubExp = 0;
async function getScPublicClientId(force = false) {
  if (!force && scPubId && Date.now() < scPubExp) return scPubId;
  const ua = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' };
  const page = await fetch('https://soundcloud.com/', { headers: ua });
  if (!page.ok) throw new Error('SoundCloud homepage HTTP ' + page.status);
  const html = await page.text();
  const scripts = [...html.matchAll(/<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)].map((m) => m[1]);
  for (const src of scripts.slice(-6).reverse()) {
    const js = await fetch(src, { headers: ua }).then((r) => (r.ok ? r.text() : '')).catch(() => '');
    const m = /client_id\s*:\s*"([a-zA-Z0-9]{20,40})"/.exec(js) || /client_id=([a-zA-Z0-9]{20,40})/.exec(js);
    if (m) {
      scPubId = m[1];
      scPubExp = Date.now() + 6 * 3600 * 1000;
      return scPubId;
    }
  }
  throw new Error('Could not resolve SoundCloud public client_id');
}
async function scV2Get(url, tries = 2) {
  const cid = await getScPublicClientId(tries < 2);
  const sep = url.includes('?') ? '&' : '?';
  const r = await fetch(`${url}${sep}client_id=${encodeURIComponent(cid)}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', Accept: 'application/json' },
  });
  if ((r.status === 401 || r.status === 403) && tries > 1) { scPubId = null; return scV2Get(url, tries - 1); }
  if (r.status === 429) throw new Error('SoundCloud is rate limiting (HTTP 429)');
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw new Error('SoundCloud HTTP ' + r.status);
  return j;
}

function collectScTracks(list, want, out) {
  for (const t of list) {
    const len = Math.round((Number(t.duration) || 0) / 1000);
    if (len < MIN_SET_SECONDS || !t.id || !t.created_at || !/^https:\/\/soundcloud\.com\//.test(t.permalink_url || '')) continue;
    const hay = norm([t.title, t.user && (t.user.username || t.user.full_name), t.tag_list].join(' | '));
    if (!hay.includes(want)) continue;
    out.set('sc:' + t.id, { key: 'sc:' + t.id, src: 'sc', url: t.permalink_url, title: t.title, by: t.user ? t.user.username || '' : '', date: String(t.created_at).slice(0, 10).replace(/\//g, '-'), len, plays: t.playback_count || 0, pic: String(t.artwork_url || (t.user && t.user.avatar_url) || '').replace('-large.', '-t200x200.') });
  }
}

async function fetchArtistScSetsOAuth(name) {
  const want = norm(name), out = new Map();
  let url = `${SC_API}/tracks?q=${encodeURIComponent(name)}&access=playable&limit=50&linked_partitioning=true`;
  for (let page = 0; page < 3 && url; page++) {
    const j = await scGet(url);
    const list = Array.isArray(j) ? j : (j && j.collection) || [];
    collectScTracks(list, want, out);
    url = !Array.isArray(j) && j && j.next_href ? j.next_href : '';
    await sleep(500);
  }
  return [...out.values()];
}

async function fetchArtistScSetsPublic(name) {
  const want = norm(name), out = new Map();
  let url = `${SC_V2}/search/tracks?q=${encodeURIComponent(name)}&limit=50&offset=0&linked_partitioning=1`;
  for (let page = 0; page < 3 && url; page++) {
    const j = await scV2Get(url);
    const list = (j && j.collection) || [];
    collectScTracks(list, want, out);
    url = j && j.next_href ? j.next_href : '';
    await sleep(500);
  }
  return [...out.values()];
}

async function fetchArtistScSets(name) {
  if (scOAuthOn()) {
    try { return await fetchArtistScSetsOAuth(name); } catch { /* fallback to public search */ }
  }
  return fetchArtistScSetsPublic(name);
}

/* ---------- YouTube (Data API v3, free key from Google Cloud: YOUTUBE_API_KEY) ---------- */
const YT_KEY = process.env.YOUTUBE_API_KEY;
const YT_API = process.env.YOUTUBE_API || 'https://www.googleapis.com/youtube/v3';
const ytOn = () => !!YT_KEY;
async function ytGet(endpoint, params) {
  const r = await fetch(`${YT_API}/${endpoint}?${new URLSearchParams({ ...params, key: YT_KEY })}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const reason = j.error && j.error.errors && j.error.errors[0] && j.error.errors[0].reason;
    throw new Error('YouTube: ' + (reason === 'quotaExceeded' ? 'daily quota used up, try again tomorrow' : (j.error && j.error.message) || 'HTTP ' + r.status));
  }
  return j;
}
const isoSeconds = (d) => { const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(d || ''); return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0; };
// Long videos (over 20 min from YouTube's filter), then the exact length decides: 30 minutes or more.
async function fetchArtistYtSets(name) {
  const want = norm(name);
  const found = await ytGet('search', { part: 'snippet', q: `"${name}" set`, type: 'video', videoDuration: 'long', videoEmbeddable: 'true', order: 'date', maxResults: '50' });
  const ids = (found.items || []).map((i) => i.id && i.id.videoId).filter(Boolean);
  if (!ids.length) return [];
  const det = await ytGet('videos', { part: 'contentDetails,snippet', id: ids.join(','), maxResults: '50' });
  const out = [];
  for (const v of det.items || []) {
    const len = isoSeconds(v.contentDetails && v.contentDetails.duration), sn = v.snippet || {};
    if (len < MIN_SET_SECONDS || !sn.publishedAt) continue;
    if (!norm([sn.title, sn.channelTitle, ...(sn.tags || [])].join(' | ')).includes(want)) continue;
    out.push({ key: 'yt:' + v.id, src: 'yt', url: 'https://www.youtube.com/watch?v=' + v.id, title: sn.title, by: sn.channelTitle || '', date: String(sn.publishedAt).slice(0, 10), len, plays: 0, pic: (sn.thumbnails && ((sn.thumbnails.medium || sn.thumbnails.default || {}).url)) || '' });
  }
  return out;
}
// All sources for one artist; one failing does not hide the other.
async function fetchAllSets(name) {
  const errs = []; let list = [];
  try { list = list.concat(await fetchArtistSets(name)); } catch (e) { errs.push('Mixcloud: ' + e.message); }
  try { list = list.concat(await fetchArtistScSets(name)); } catch (e) { errs.push('SoundCloud: ' + e.message); }
  if (ytOn()) { try { list = list.concat(await fetchArtistYtSets(name)); } catch (e) { errs.push(e.message); } }
  if (errs.length && !list.length) throw new Error(errs.join('; '));
  return list;
}
const setSources = () => ['mc', 'sc', ytOn() && 'yt', 'pic'].filter(Boolean).join('+');
let setsCache = null, setsRunning = false, setsQueued = null, setsLastRun = 0;
async function getSets() {
  if (!setsCache) {
    try { setsCache = JSON.parse(await load('sets', SETS_FILE, 'null')); } catch { setsCache = null; }
    if (!setsCache || typeof setsCache !== 'object') setsCache = { updatedAt: 0, sets: {}, errors: {} };
    setsCache.sets = setsCache.sets || {}; setsCache.errors = setsCache.errors || {};
  }
  return setsCache;
}
async function refreshSets(mode) {
  if (setsRunning) { setsQueued = setsQueued === 'all' || mode === 'all' ? 'all' : 'missing'; return; }
  setsRunning = true; setsLastRun = Date.now();
  try {
    const artists = JSON.parse(await loadList());
    const c = await getSets();
    const ids = new Set(artists.map((a) => String(a.id)));
    for (const k of Object.keys(c.sets)) if (!ids.has(k)) delete c.sets[k];
    for (const k of Object.keys(c.errors)) if (!ids.has(k)) delete c.errors[k];
    if (mode === 'all') c.errors = {};
    let ok = 0;
    for (const a of artists) {
      const id = String(a.id);
      if (mode === 'missing' && c.sets[id]) continue;
      try { c.sets[id] = await fetchAllSets(a.name); delete c.errors[id]; ok++; }
      catch (e) { c.errors[id] = a.name + ': ' + e.message; }
      await sleep(600);
    }
    if (ok > 0 && (mode === 'all' || !c.updatedAt)) c.updatedAt = Date.now();
    if (mode === 'all') c.src = setSources();
    await save('sets', SETS_FILE, JSON.stringify(c));
  } catch (e) {
    console.log('sets refresh failed:', e.message);
  } finally {
    setsRunning = false;
    if (setsQueued) { const m = setsQueued; setsQueued = null; refreshSets(m); }
  }
}

/* ---------- http ---------- */
const zlib = require('zlib');
const wantsGzip = (res) => /\bgzip\b/.test((res.req && res.req.headers['accept-encoding']) || '');
const json = (res, code, obj) => {
  const body = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj));
  if (body.length > 1024 && wantsGzip(res)) { res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding', 'Cache-Control': 'no-store' }); res.end(zlib.gzipSync(body)); }
  else { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(body); }
};
let pageCache = null; // the page, its gzip copy and an ETag, rebuilt only when index.html changes
function pageFor() {
  const f = path.join(__dirname, 'index.html'), m = fs.statSync(f).mtimeMs;
  if (!pageCache || pageCache.m !== m) { const raw = fs.readFileSync(f); pageCache = { m, raw, gz: zlib.gzipSync(raw, { level: 9 }), etag: '"' + require('crypto').createHash('sha1').update(raw).digest('hex').slice(0, 16) + '"' }; }
  return pageCache;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const keyOk = REFRESH_KEY && u.pathname === '/api/refresh' && u.searchParams.get('key') === REFRESH_KEY;
  if (PASSWORD && !keyOk) {
    const given = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
    if (given.split(':').slice(1).join(':') !== PASSWORD) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="RA Gigs"' });
      res.end('Password required');
      return;
    }
  }

  if (u.pathname === '/api/artists' && req.method === 'GET') {
    try { json(res, 200, await loadList()); }
    catch (e) { console.log('loadList failed:', e.message); json(res, 502, { error: e.message }); }
    return;
  }
  if (u.pathname === '/api/artists' && req.method === 'PUT') {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', async () => {
      try {
        const list = JSON.parse(b);
        if (!Array.isArray(list)) throw new Error('not an array');
        await saveList(JSON.stringify(list));
        json(res, 200, { ok: true });
        refresh('missing'); // fetch gigs for newly added artists in the background
        refreshSets('missing');
      } catch (e) { json(res, 400, { error: e.message }); }
    });
    return;
  }
  if (u.pathname === '/api/marks' && req.method === 'GET') {
    try { json(res, 200, await loadMarks()); } catch (e) { json(res, 502, { error: e.message }); }
    return;
  }
  if (u.pathname === '/api/marks' && req.method === 'POST') {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', async () => {
      try {
        const { id, state, date } = JSON.parse(b);
        if (!/^[\w-]{1,40}$/.test(String(id))) throw new Error('bad id');
        if (!['none', 'wish', 'bought'].includes(state)) throw new Error('bad state');
        if (state !== 'none' && !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error('bad date');
        const out = await withLock(async () => {
          const m = await loadMarks();
          if (state === 'none') delete m[id]; else m[id] = { s: state, d: date };
          const min = new Date(Date.now() - 14 * 864e5).toISOString().slice(0, 10); // forget events from over two weeks ago
          for (const k of Object.keys(m)) if (!m[k] || !m[k].d || m[k].d < min) delete m[k];
          await save('marks', MARKS_FILE, JSON.stringify(m));
          return m;
        });
        json(res, 200, out);
      } catch (e) { json(res, 400, { error: e.message }); }
    });
    return;
  }
  if (u.pathname === '/api/gigs' && req.method === 'GET') {
    try {
      const c = await getCache();
      if (!running && (Date.now() - c.updatedAt > STALE_MS || c.v !== 4) && Date.now() - lastRun > 10 * 60 * 1000) refresh('all');
      json(res, 200, { updatedAt: c.updatedAt, gigs: c.gigs, errors: Object.values(c.errors), refreshing: running, flyer: FLYER_OPTS[flyerIdx].trim() || 'none', flyerNote });
    } catch (e) { json(res, 502, { error: e.message }); }
    return;
  }
  if (u.pathname === '/api/sets' && req.method === 'GET') {
    try {
      const c = await getSets();
      const ids = JSON.parse(await loadList()).map((a) => String(a.id));
      if (!setsRunning && Date.now() - setsLastRun > 10 * 60 * 1000) {
        if (Date.now() - c.updatedAt > STALE_MS || c.src !== setSources()) refreshSets('all');
        else if (ids.some((id) => !c.sets[id])) refreshSets('missing');
      }
      json(res, 200, { updatedAt: c.updatedAt, sets: c.sets, errors: Object.values(c.errors), refreshing: setsRunning, sources: setSources() });
    } catch (e) { json(res, 502, { error: e.message }); }
    return;
  }
  if (u.pathname === '/api/refresh' && (req.method === 'POST' || req.method === 'GET')) {
    refresh('all');
    refreshSets('all');
    json(res, 200, { started: true });
    return;
  }
  if (req.method === 'POST' && u.pathname === '/gql') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const r = await fetch(RA_ENDPOINT, { method: 'POST', headers: RA_HEADERS, body });
        const text = await r.text();
        if (!r.ok) console.log('RA responded', r.status, text.slice(0, 300));
        res.writeHead(r.status, { 'Content-Type': 'application/json' });
        res.end(text);
      } catch (e) {
        json(res, 502, { errors: [{ message: 'Proxy error: ' + e.message }] });
      }
    });
    return;
  }
  if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
    const p = pageFor(), head = { 'Content-Type': 'text/html; charset=utf-8', ETag: p.etag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' };
    if (req.headers['if-none-match'] === p.etag) { res.writeHead(304, head); res.end(); return; }
    if (wantsGzip(res)) { res.writeHead(200, Object.assign(head, { 'Content-Encoding': 'gzip' })); res.end(p.gz); } else { res.writeHead(200, head); res.end(p.raw); }
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, () => console.log(`RA Gigs running on http://localhost:${PORT}`));
