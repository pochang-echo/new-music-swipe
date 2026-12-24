/* FreshSwipe — Spotify 新歌探索（純前端，Authorization Code + PKCE）
 *
 * 以 Spotify Web API「Personal tier」(2026-12) 可用的端點實作：
 *   GET /me/top/{artists|tracks}, GET /me/tracks      → 建立品味模型
 *   GET /artists/{id}/albums                          → 喜歡的歌手的新發行、合作作品
 *   GET /search (tag:new / label: / genre:)           → 探索來源
 *   GET /albums?ids=                                  → 取得曲目與廠牌
 *   GET /me/library/contains, PUT/DELETE /me/library  → 過濾已收藏、收藏/取消
 *   POST /me/playlists, POST /playlists/{id}/items    → (選用) 加入播放清單
 * 已被 Spotify 移除、因此不使用：recommendations、related artists、artist genres、
 * popularity、preview_url、browse/new-releases。
 */
'use strict';

const AUTH_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const API = 'https://api.spotify.com/v1';
const SCOPES = [
  'user-top-read', 'user-library-read', 'user-library-modify',
  'playlist-modify-private',
  'user-modify-playback-state', 'user-read-playback-state', // 在你的 Spotify App 上播放整首
].join(' ');
const REDIRECT_URI = location.origin + location.pathname.replace(/index\.html$/, '');
const DAY = 86400000;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ───────────── storage ───────────── */
const store = {
  get(k, d) { try { const v = localStorage.getItem('fs.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('fs.' + k, JSON.stringify(v)); } catch { /* quota full: ignore */ } },
  del(k) { localStorage.removeItem('fs.' + k); },
};

let settings = Object.assign({ days: 30, autoplay: true, playlist: false, genres: '', fresh: false, deviceId: '', deviceName: '' }, store.get('settings', {}));
/* 品味模型：artists{id:{n,w,l,s,src}}  labels{name:{w,l,s}}  genres{name:{w}}  sources{key:{l,s}} */
let model = store.get('model', null);
let seen = store.get('seen', { ids: [], keys: [], albums: [] });
let likedList = store.get('liked', []);
let albumCache = store.get('albumCache', {}); // `${artistId}|${group}` → {t, items}
const seenIds = new Set(seen.ids), seenKeys = new Set(seen.keys), seenAlbums = new Set(seen.albums || []);
const bestTrackCache = store.get('bestTrack', {}); // albumId → 該專輯最受歡迎曲目的 id

const saveModel = () => store.set('model', model);
function saveSeen() {
  store.set('seen', { ids: [...seenIds].slice(-6000), keys: [...seenKeys].slice(-6000), albums: [...seenAlbums].slice(-3000) });
}

/* ───────────── auth (PKCE) ───────────── */
function b64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function randomString(n) { return b64url(crypto.getRandomValues(new Uint8Array(n))); }

async function login(clientId) {
  const verifier = randomString(64), state = randomString(16);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  sessionStorage.setItem('fs.pkce', JSON.stringify({ verifier, state }));
  location.assign(AUTH_URL + '?' + new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: REDIRECT_URI, scope: SCOPES,
    code_challenge_method: 'S256', code_challenge: challenge, state,
  }));
}

async function tokenRequest(params) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: store.get('clientId', ''), ...params }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(json.error_description || json.error || `token ${res.status}`); e.code = json.error; throw e; }
  const prev = store.get('tokens', {});
  store.set('tokens', {
    access: json.access_token, refresh: json.refresh_token || prev.refresh,
    expires: Date.now() + (json.expires_in || 3600) * 1000,
    scope: json.scope || prev.scope || '',
  });
  return json.access_token;
}

async function handleRedirect() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return null;
  history.replaceState(null, '', REDIRECT_URI);
  const pkce = JSON.parse(sessionStorage.getItem('fs.pkce') || 'null');
  sessionStorage.removeItem('fs.pkce');
  if (q.has('error')) throw new Error('Spotify 授權未完成：' + q.get('error'));
  if (!pkce || pkce.state !== q.get('state')) throw new Error('登入狀態不符，請再登入一次。');
  return tokenRequest({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: REDIRECT_URI, code_verifier: pkce.verifier });
}

let refreshing = null;
async function getToken() {
  const t = store.get('tokens', null);
  if (!t) return null;
  if (t.expires - Date.now() > 60000) return t.access;
  if (!t.refresh) return null;
  refreshing ??= tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh })
    .catch((e) => { if (e.code === 'invalid_grant') { store.del('tokens'); return null; } throw e; })
    .finally(() => { refreshing = null; });
  return refreshing;
}

function logout() { store.del('tokens'); location.reload(); }

/* ───────────── API（序列化送出，避免瞬間爆量；處理 429） ───────────── */
class ApiError extends Error {
  constructor(msg, status, reason) { super(msg); this.status = status; this.reason = reason; }
}
let chain = Promise.resolve();
let quotaBlockedUntil = 0;

function api(path, opts = {}) {
  const run = () => apiNow(path, opts);
  const p = chain.then(run, run);
  chain = p.catch(() => {}).then(() => sleep(60));
  return p;
}

async function apiNow(path, { method = 'GET', query, body, quiet } = {}, attempt = 0) {
  if (Date.now() < quotaBlockedUntil) throw new ApiError('quota', 429, 'QUOTA_EXCEEDED');
  const token = await getToken();
  if (!token) { showSetup('登入已過期，請重新登入。'); throw new ApiError('no token', 401); }
  const url = API + path + (query ? '?' + new URLSearchParams(query) : '');
  const res = await fetch(url, {
    method, headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 429) {
    const json = await res.json().catch(() => ({}));
    const wait = Number(res.headers.get('Retry-After')) || 2;
    if (json?.error?.reason === 'QUOTA_EXCEEDED' || wait > 20 || attempt >= 3) {
      quotaBlockedUntil = Date.now() + wait * 1000;
      banner(`Spotify API 額度暫時用完，約 ${fmtWait(wait)}後可再試。已載入的卡片仍可繼續滑。`);
      throw new ApiError('quota', 429, 'QUOTA_EXCEEDED');
    }
    await sleep(wait * 1000 + 200);
    return apiNow(path, { method, query, body, quiet }, attempt + 1);
  }
  if (res.status === 401 && attempt === 0) {
    const t = store.get('tokens', null);
    if (t) { t.expires = 0; store.set('tokens', t); }
    return apiNow(path, { method, query, body, quiet }, 1);
  }
  if (!res.ok) {
    const json = await res.json().catch(() => ({}));
    const msg = json?.error?.message || res.statusText;
    if (res.status === 403 && !quiet) banner(`Spotify 拒絕了請求（403：${msg}）。請確認這個帳號已加入 app 的 User Management，且 app 擁有者是 Premium。`);
    throw new ApiError(msg, res.status, json?.error?.reason);
  }
  if (res.status === 204) return null;
  const text = await res.text();
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}
const fmtWait = (s) => (s >= 3600 ? Math.ceil(s / 3600) + ' 小時' : s >= 60 ? Math.ceil(s / 60) + ' 分鐘' : s + ' 秒');

/* ───────────── 品味模型 ───────────── */
function bumpArtist(a, w, src) {
  if (!a?.id) return;
  const e = (model.artists[a.id] ??= { n: a.name, w: 0, l: 0, s: 0, src });
  e.w += w;
  return e;
}

async function buildModel() {
  model = { built: Date.now(), artists: {}, labels: {}, genres: {}, sources: {} };
  const rank = (i, n) => 1 - 0.7 * (i / Math.max(n, 1)); // 排名越前權重越高
  const jobs = [
    ['/me/top/artists', { time_range: 'short_term', limit: 50 }, 3.0, 'artist'],
    ['/me/top/artists', { time_range: 'medium_term', limit: 50 }, 2.0, 'artist'],
    ['/me/top/artists', { time_range: 'long_term', limit: 50 }, 1.0, 'artist'],
    ['/me/top/tracks', { time_range: 'short_term', limit: 50 }, 1.5, 'track'],
    ['/me/tracks', { limit: 50 }, 1.2, 'saved'],
  ];
  let ok = 0;
  for (const [path, query, mult, kind] of jobs) {
    let res;
    try { res = await api(path, { query }); } catch (e) { if (e.reason === 'QUOTA_EXCEEDED' || e.status === 401) throw e; continue; }
    ok++;
    const items = res?.items || [];
    items.forEach((it, i) => {
      const w = mult * rank(i, items.length);
      if (kind === 'artist') {
        bumpArtist(it, w, 'top');
        // genres 欄位在 Personal tier 已不保證存在；有就用
        (it.genres || []).forEach((g) => { (model.genres[g] ??= { w: 0 }).w += w * 0.5; });
      } else {
        const tr = kind === 'saved' ? it.track : it;
        (tr?.artists || []).forEach((a, j) => bumpArtist(a, w * (j === 0 ? 0.6 : 0.3), 'top'));
        if (tr?.id) seenIds.add(tr.id); // 已經在聽的歌不必再推薦
      }
    });
  }
  if (!ok) throw new Error('讀不到聆聽資料');
  saveModel(); saveSeen();
}

function sortedArtists() {
  return Object.entries(model.artists)
    .filter(([, a]) => !isMuted(a) && a.w > 0)
    .sort((x, y) => y[1].w - x[1].w);
}
const isMuted = (a) => a.s >= 3 && a.l === 0 && a.src !== 'top';
function maxArtistW() { const s = sortedArtists(); return s.length ? s[0][1].w : 1; }
function sourceFactor(key) {
  const s = model.sources[key] || { l: 0, s: 0 };
  return (s.l + 1.5) / (s.l + s.s + 3) * 2; // 平滑後的收藏率，初始 = 1
}

/* ───────────── 候選歌曲產生 ───────────── */
const queue = [];           // 尚未滑的卡片
const swiped = [];          // 已滑過（供復原）
const newSession = () => ({ artistCursor: 0, collabCursor: 0, plCursor: 0, priority: [], plPriority: [], labelsDone: new Set(), playlistsDone: new Set(), genreOffsets: {}, freshOffset: 0, exhausted: false, albumsQueued: new Set() });
const session = newSession();
let filling = false;

function cutoffDate() { return new Date(Date.now() - settings.days * DAY).toISOString().slice(0, 10); }
function isFresh(al) {
  if (!al?.release_date || al.release_date_precision !== 'day') return false;
  const today = new Date(Date.now() + DAY).toISOString().slice(0, 10);
  return al.release_date >= cutoffDate() && al.release_date <= today;
}
const slimAlbum = (al) => ({
  id: al.id, name: al.name, album_type: al.album_type, album_group: al.album_group,
  release_date: al.release_date, release_date_precision: al.release_date_precision,
  artists: (al.artists || []).map((a) => ({ id: a.id, name: a.name })),
});

async function artistAlbums(artistId, group) {
  const key = artistId + '|' + group;
  const c = albumCache[key];
  if (c && Date.now() - c.t < 12 * 3600e3) return c.items;
  const res = await api(`/artists/${artistId}/albums`, { query: { include_groups: group, limit: 10 } });
  let items = (res?.items || []).filter(Boolean);
  // 多個 group 一起查時會先列完專輯才列單曲；滿頁全是專輯就補查單曲
  if (group === 'album,single' && items.length === 10 && res.total > 10 && items.every((x) => x.album_group === 'album' || x.album_type === 'album')) {
    const r2 = await api(`/artists/${artistId}/albums`, { query: { include_groups: 'single', limit: 10 } });
    items = items.concat((r2?.items || []).filter(Boolean));
  }
  items = items.map(slimAlbum);
  albumCache[key] = { t: Date.now(), items };
  return items;
}
function saveAlbumCache() {
  const now = Date.now();
  for (const k of Object.keys(albumCache)) if (now - albumCache[k].t > 24 * 3600e3) delete albumCache[k];
  store.set('albumCache', albumCache);
}

/* 讀別人公開歌單的曲目（取最後 100 首：新加入的歌通常在尾端） */
async function playlistTracks(id, total) {
  const res = await api(`/playlists/${id}/items`, { query: { limit: 100, offset: total > 100 ? total - 100 : 0 } }).catch(softFail);
  if (!res?.items) return null;
  return res.items.map((it) => (it && !it.is_local ? it.item || it.track : null))
    .filter((t) => t && t.id && (t.type || 'track') === 'track' && t.album);
}

/* 每一輪從各來源收集「專輯」→ 之後一次批次取曲目 */
async function collectRound() {
  const picks = []; // {album, source, reason, focus?:artistId, label?, genre?}
  const add = (album, extra) => {
    if (!album?.id || session.albumsQueued.has(album.id) || !isFresh(album)) return;
    if (album.album_type === 'compilation') return;
    session.albumsQueued.add(album.id);
    picks.push({ album, ...extra });
  };
  const artists = sortedArtists().slice(0, 150);

  // 1) 剛收藏的歌手優先 + 依權重往下掃常聽歌手的新發行
  const batch = [];
  while (session.priority.length && batch.length < 3) {
    const id = session.priority.shift();
    if (model.artists[id]) batch.push([id, model.artists[id], true]);
  }
  while (session.artistCursor < artists.length && batch.length < 8) {
    const [id, a] = artists[session.artistCursor++];
    if (!batch.some((b) => b[0] === id)) batch.push([id, a, false]);
  }
  for (const [id, a, fromLike] of batch) {
    const items = await artistAlbums(id, 'album,single');
    for (const al of items) {
      add(al, a.src === 'top' && !fromLike
        ? { source: 'artist', reason: `你常聽 <b>${esc(a.n)}</b>`, focus: id }
        : { source: 'liked', reason: `因為你收藏了 <b>${esc(a.n)}</b> 的歌`, focus: id });
    }
  }

  // 2) 探索：常聽歌手參與的合作作品（帶出新的歌手）
  for (let k = 0; k < 2 && session.collabCursor < Math.min(artists.length, 40); k++) {
    const [id, a] = artists[session.collabCursor++];
    const items = await artistAlbums(id, 'appears_on');
    for (const al of items) {
      if (al.artists.some((x) => /^various artists$/i.test(x.name))) continue;
      add(al, { source: 'collab', reason: `<b>${esc(a.n)}</b> 參與的合作`, focus: id });
    }
  }

  // 3) 探索：你收藏過的廠牌的近期發行
  const label = Object.entries(model.labels).filter(([n, l]) => l.w > 0 && !session.labelsDone.has(n)).sort((x, y) => y[1].w - x[1].w)[0];
  if (label) {
    session.labelsDone.add(label[0]);
    const res = await api('/search', { query: { q: `tag:new label:"${label[0].replace(/"/g, '')}"`, type: 'album', limit: 10 } }).catch(softFail);
    for (const al of res?.albums?.items || []) if (al) add(slimAlbum(al), { source: 'label', reason: `廠牌 <b>${esc(label[0])}</b> 的新發行`, label: label[0] });
  }

  // 4) 探索：曲風關鍵字（設定裡填的，或 API 有回傳 genres 時）
  const trackPicks = [];
  const genre = pickGenre();
  if (genre) {
    const off = session.genreOffsets[genre] || 0;
    session.genreOffsets[genre] = off + 10;
    const y = new Date().getFullYear(), yCut = Number(cutoffDate().slice(0, 4));
    const res = await api('/search', { query: { q: `genre:"${genre}" year:${yCut === y ? y : yCut + '-' + y}`, type: 'track', limit: 10, offset: off } }).catch(softFail);
    for (const tr of res?.tracks?.items || []) {
      if (tr && isFresh(tr.album)) trackPicks.push({ track: tr, album: tr.album, source: 'genre', reason: `曲風 <b>${esc(genre)}</b>`, genre });
    }
  }

  // 5) 探索：收錄你常聽歌手的歌單裡、最近才發行的歌（跟你口味有交集的歌單才採用）
  const plArtists = artists.slice(0, 40);
  let seed = null;
  while (!seed && session.plPriority.length) { const id = session.plPriority.shift(); if (model.artists[id]) seed = [id, model.artists[id]]; }
  if (!seed && session.plCursor < plArtists.length) seed = plArtists[session.plCursor++];
  if (seed) {
    const [sid, sa] = seed;
    const res = await api('/search', { query: { q: sa.n, type: 'playlist', limit: 10 } }).catch(softFail);
    const pls = (res?.playlists?.items || []).filter((pl) => pl?.id && pl.owner?.id !== 'spotify' && !session.playlistsDone.has(pl.id));
    let used = 0;
    for (const pl of pls) {
      if (used >= 2) break;
      session.playlistsDone.add(pl.id);
      const total = pl.items?.total ?? pl.tracks?.total ?? 0;
      if (total && (total < 15 || total > 2000)) continue;
      const tracks = await playlistTracks(pl.id, total);
      if (!tracks) continue;
      used++;
      const known = new Set(); let hasSeed = false;
      for (const t of tracks) for (const a of t.artists || []) {
        const e = model.artists[a.id];
        if (e && e.w > 0 && !isMuted(e)) known.add(a.id);
        if (a.id === sid) hasSeed = true;
      }
      if (!hasSeed || known.size < 3) continue;
      const boost = Math.min(known.size, 12) / 12;
      for (const t of tracks) {
        if (isFresh(t.album)) trackPicks.push({ track: t, album: t.album, source: 'playlist', boost, reason: `和 <b>${esc(sa.n)}</b> 等 ${known.size} 位你常聽的歌手同歌單` });
      }
    }
  }

  // 6) (設定裡開啟才用) 其他來源都掃完後，用「全站最近兩週新發行」補
  const personalDone = session.artistCursor >= artists.length && !session.priority.length && !session.plPriority.length && session.plCursor >= plArtists.length && !label && !genre;
  if (settings.fresh && personalDone && session.freshOffset < 200) {
    const res = await api('/search', { query: { q: 'tag:new', type: 'album', limit: 10, offset: session.freshOffset } }).catch(softFail);
    session.freshOffset += 10;
    for (const al of res?.albums?.items || []) if (al) add(slimAlbum(al), { source: 'fresh', reason: '近兩週新發行（未個人化）' });
  }

  const exhausted = personalDone && (!settings.fresh || session.freshOffset >= 200);
  return { picks, trackPicks, exhausted };
}
function softFail(e) { if (e.reason === 'QUOTA_EXCEEDED' || e.status === 401) throw e; return null; }

function pickGenre() {
  const manual = settings.genres.split(/[,，、]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  manual.forEach((g) => { (model.genres[g] ??= { w: 0 }).w = Math.max(model.genres[g].w, 2); });
  const list = Object.entries(model.genres).filter(([g, v]) => v.w > 0 && (session.genreOffsets[g] || 0) < 50)
    .sort((x, y) => (y[1].w - (session.genreOffsets[y[0]] || 0) / 10) - (x[1].w - (session.genreOffsets[x[0]] || 0) / 10));
  return list[0]?.[0] || null;
}

/* 一張專輯只出一首：挑最受歡迎的。
 * Spotify 已不提供 popularity 數字，有該欄位就用；沒有就用搜尋結果的排序（依熱門度/相關度）當依據。 */
async function bestTrack(al, pool) {
  if (pool.length < 3) return pool[0];
  const withPop = pool.filter((t) => typeof t.popularity === 'number');
  if (withPop.length === pool.length) return withPop.reduce((x, y) => (y.popularity > x.popularity ? y : x));
  const cached = pool.find((t) => t.id === bestTrackCache[al.id]);
  if (cached) return cached;
  const clean = (x) => String(x || '').replace(/["']/g, ' ').trim();
  const res = await api('/search', { query: { q: `album:"${clean(al.name)}" artist:"${clean(al.artists?.[0]?.name)}"`, type: 'track', limit: 10 } }).catch(softFail);
  const norm = (x) => String(x || '').toLowerCase().trim();
  let pick = null;
  for (const r of res?.tracks?.items || []) {
    if (!r) continue;
    pick = pool.find((t) => t.id === r.id) || pool.find((t) => norm(t.name) === norm(r.name));
    if (pick) break;
  }
  pick ||= pool[0];
  bestTrackCache[al.id] = pick.id;
  store.set('bestTrack', bestTrackCache);
  return pick;
}

/* 專輯 → 曲目卡片 */
async function resolveAlbums(picks) {
  const cards = [];
  for (let i = 0; i < picks.length; i += 20) {
    const chunk = picks.slice(i, i + 20);
    const res = await api('/albums', { query: { ids: chunk.map((p) => p.album.id).join(',') } });
    const albums = res?.albums || [];
    for (let j = 0; j < albums.length; j++) {
      const al = albums[j], p = chunk[j];
      if (!al) continue;
      let tracks = (al.tracks?.items || []).filter((t) => t && t.id && t.is_playable !== false);
      if (p.focus && p.source === 'collab') tracks = tracks.filter((t) => t.artists.some((a) => a.id === p.focus));
      if (!tracks.length) continue;
      const full = tracks.filter((t) => t.duration_ms >= 90000);
      cards.push(makeCard(await bestTrack(al, full.length ? full : tracks), al, p));
    }
  }
  return cards;
}

function makeCard(t, al, p) {
  return {
    id: t.id, uri: t.uri || `spotify:track:${t.id}`, name: t.name, explicit: !!t.explicit,
    artists: (t.artists || []).map((a) => ({ id: a.id, name: a.name })),
    album: { id: al.id, name: al.name, type: al.album_type, date: al.release_date, label: al.label || '', image: al.images?.[0]?.url || '', thumb: (al.images?.[al.images.length - 1] || al.images?.[0])?.url || '' },
    source: p.source, reason: p.reason, genre: p.genre || null, boost: p.boost || 0,
  };
}
const dedupeKey = (c) => c.name.toLowerCase().replace(/\s*[\(\[\-–].*$/, '').trim() + '|' + (c.artists[0]?.id || '');

function scoreCard(c) {
  const base = { artist: 3, liked: 3.2, playlist: 2.2, collab: 1.6, label: 1.6, genre: 1.6, fresh: 0.4 }[c.source] || 1;
  const maxW = maxArtistW();
  let aff = 0, neg = 0;
  for (const a of c.artists) {
    const e = model.artists[a.id];
    if (!e) continue;
    aff = Math.max(aff, e.w / maxW);
    if (e.w < 0) neg += e.w;
  }
  const lab = model.labels[c.album.label]?.w || 0;
  const age = (Date.now() - Date.parse(c.album.date)) / DAY;
  return base * sourceFactor(c.source) + (c.boost || 0) * 2 + aff * 3 + neg + Math.max(-1, Math.min(lab, 2)) * 0.5
    + Math.max(0, 1 - age / settings.days) * 0.6 + Math.random() * 0.8;
}

async function fillDeck() {
  if (filling || session.exhausted) return;
  filling = true;
  setDeckMessage(queue.length ? null : '正在幫你找最近的新歌…', true);
  try {
    for (let round = 0; round < 14 && queue.length < 10; round++) {
      const { picks, trackPicks, exhausted } = await collectRound();
      let cards = await resolveAlbums(picks);
      // 同一張專輯有多首候選時，留最多歌單收錄的那首（其次看 popularity，如果 API 有給）
      const freq = {};
      trackPicks.forEach((p) => { freq[p.track.id] = (freq[p.track.id] || 0) + 1; });
      trackPicks.sort((x, y) => freq[y.track.id] - freq[x.track.id] || (y.track.popularity || 0) - (x.track.popularity || 0));
      cards = cards.concat(trackPicks.map((p) => makeCard(p.track, p.album, p)));
      // 去重：看過的、名稱相同的版本、被靜音的歌手
      cards = cards.filter((c) => {
        const k = dedupeKey(c);
        if (seenIds.has(c.id) || seenKeys.has(k) || seenAlbums.has(c.album.id)) return false;
        if (queue.some((q) => q.id === c.id || dedupeKey(q) === k || q.album.id === c.album.id)) return false;
        if (c.artists.every((a) => model.artists[a.id] && isMuted(model.artists[a.id]))) return false;
        return true;
      });
      const uniq = []; const ks = new Set();
      for (const c of cards) { const k = dedupeKey(c), ak = 'album:' + c.album.id; if (!ks.has(k) && !ks.has(ak)) { ks.add(k); ks.add(ak); uniq.push(c); } }
      // 已在「已按讚的歌曲」的不推薦
      const fresh = [];
      for (let i = 0; i < uniq.length; i += 40) {
        const chunk = uniq.slice(i, i + 40);
        const flags = await api('/me/library/contains', { query: { uris: chunk.map((c) => c.uri).join(',') } }).catch(softFail);
        chunk.forEach((c, j) => { if (Array.isArray(flags) && flags[j]) { seenIds.add(c.id); } else fresh.push(c); });
      }
      fresh.forEach((c) => { c.score = scoreCard(c); });
      enqueue(fresh);
      saveAlbumCache();
      render();
      if (exhausted) { session.exhausted = true; break; }
    }
  } catch (e) {
    console.error(e);
    if (e.reason !== 'QUOTA_EXCEEDED' && e.status !== 401 && e.status !== 403) banner('讀取推薦時發生錯誤：' + e.message);
  } finally {
    filling = false;
    saveSeen();
    render();
  }
}

/* 保留最上面那張不動，其餘依分數排序，並避免同一位歌手連續出現 */
function enqueue(cards) {
  const top = queue.shift();
  const rest = queue.concat(cards).sort((a, b) => b.score - a.score);
  const out = top ? [top] : [];
  while (rest.length) {
    const prev = out[out.length - 1]?.artists[0]?.id;
    let i = rest.findIndex((c) => c.artists[0]?.id !== prev);
    if (i < 0) i = 0;
    out.push(rest.splice(i, 1)[0]);
  }
  queue.length = 0; queue.push(...out);
}

/* ───────────── 滑動後的學習 ───────────── */
function learn(card, liked, sign = 1) {
  const src = (model.sources[card.source] ??= { l: 0, s: 0 });
  if (liked) src.l = Math.max(0, src.l + sign); else src.s = Math.max(0, src.s + sign);
  card.artists.forEach((a, i) => {
    const e = bumpArtist(a, 0, 'found');
    if (liked) { e.w += sign * (i === 0 ? 2.5 : 1.5); e.l = Math.max(0, e.l + sign); }
    else { e.w -= sign * (e.src === 'top' ? 0.25 : 0.8); e.s = Math.max(0, e.s + sign); }
  });
  if (card.album.label) {
    const l = (model.labels[card.album.label] ??= { w: 0, l: 0, s: 0 });
    l.w += sign * (liked ? 1.5 : -0.4);
    if (liked) l.l = Math.max(0, l.l + sign); else l.s = Math.max(0, l.s + sign);
  }
  if (card.genre && model.genres[card.genre]) model.genres[card.genre].w += sign * (liked ? 1 : -0.5);
  saveModel();
}

async function decide(liked) {
  const card = queue.shift();
  if (!card) return;
  swiped.push({ card, liked });
  if (swiped.length > 30) swiped.shift();
  seenIds.add(card.id); seenKeys.add(dedupeKey(card)); seenAlbums.add(card.album.id);
  learn(card, liked);
  if (liked) {
    likedList.unshift({ id: card.id, name: card.name, artists: card.artists.map((a) => a.name).join(', '), thumb: card.album.thumb, at: Date.now() });
    store.set('liked', likedList.slice(0, 500));
    // 剛收藏的歌手排到下一輪最前面去找更多；並讓排隊中的卡片依新偏好重排
    card.artists.forEach((a) => { if (!session.priority.includes(a.id)) session.priority.push(a.id); });
    if (card.artists[0] && !session.plPriority.includes(card.artists[0].id)) session.plPriority.push(card.artists[0].id);
    session.exhausted = false;
    saveToSpotify(card);
  }
  queue.forEach((c) => { c.score = scoreCard(c); });
  enqueue([]);
  saveSeen();
  render();
  if (queue.length < 5) fillDeck();
}

async function saveToSpotify(card) {
  try {
    await api('/me/library', { method: 'PUT', query: { uris: card.uri } });
    if (settings.playlist) {
      let pid = store.get('playlistId', null);
      if (!pid) {
        const pl = await api('/me/playlists', { method: 'POST', body: { name: 'FreshSwipe 新歌', public: false, description: '在 FreshSwipe 右滑收藏的新發行歌曲' } });
        pid = pl.id; store.set('playlistId', pid);
      }
      await api(`/playlists/${pid}/items`, { method: 'POST', body: { uris: [card.uri] } }).catch((e) => {
        if (e.status === 404) store.del('playlistId');
        throw e;
      });
    }
    toast(`已加入「已按讚的歌曲」：${card.name}`);
  } catch (e) {
    if (e.reason !== 'QUOTA_EXCEEDED') toast('收藏到 Spotify 失敗：' + e.message);
  }
}

async function undo() {
  const last = swiped.pop();
  if (!last) return;
  const { card, liked } = last;
  learn(card, liked, -1);
  seenIds.delete(card.id); seenKeys.delete(dedupeKey(card)); seenAlbums.delete(card.album.id);
  if (liked) {
    likedList = likedList.filter((x) => x.id !== card.id);
    store.set('liked', likedList);
    api('/me/library', { method: 'DELETE', query: { uris: card.uri } }).then(() => toast('已取消收藏'), () => toast('取消收藏失敗，請到 Spotify 手動移除'));
  }
  queue.unshift(card);
  saveSeen();
  render();
}

/* ───────────── 播放器 ─────────────
 * 優先用 Web API 讓歌在你的 Spotify App 上播放整首（需要 Premium，且 App 是開著的）。
 * 做不到時退回下方的嵌入式播放器（只能播預覽片段，且登入狀態由 Spotify 的 iframe 自己決定）。 */
const ICON = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke-linejoin="round"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M8.5 5.5v13M15.5 5.5v13"/></svg>',
};
const remote = { ok: null, playing: false, uri: null, device: '' }; // ok: null=還沒試過, true=可用, false=不可用
const hasPlayScope = () => (store.get('tokens', {}).scope || '').includes('user-modify-playback-state');
function setPlayIcon(playing) { $('play-btn').innerHTML = playing ? ICON.pause : ICON.play; }
function showRemote() {
  const on = remote.ok === true;
  $('player-wrap').classList.toggle('hidden', on);
  $('remote-status').classList.toggle('hidden', !on);
  if (on) $('remote-text').textContent = remote.playing ? `正在 ${remote.device || '你的 Spotify'} 播放` : `已暫停 · ${remote.device || 'Spotify'}`;
}

/* 決定在哪台裝置播：設定裡指定的那台；沒指定就挑「跟這個瀏覽器同類型」的裝置
 * （手機上開就播在手機），不會跟著 Spotify 目前使用中的其他裝置跑。 */
function thisDeviceType() {
  const ua = navigator.userAgent;
  if (/iPad|Tablet/i.test(ua)) return 'Tablet';
  if (/iPhone|iPod|Android.*Mobile|Mobile/i.test(ua)) return 'Smartphone';
  return 'Computer';
}
async function listDevices() {
  return (await api('/me/player/devices', { quiet: true }))?.devices?.filter((d) => d.id && !d.is_restricted) || [];
}
async function pickDevice() {
  const list = await listDevices();
  let dev;
  if (settings.deviceId) dev = list.find((d) => d.id === settings.deviceId) || list.find((d) => d.name === settings.deviceName);
  else dev = list.find((d) => d.type === thisDeviceType());
  if (!dev) {
    const err = new Error('nodevice'); err.nodevice = true;
    err.hint = settings.deviceId ? `找不到「${settings.deviceName}」` : `找不到這台${thisDeviceType() === 'Computer' ? '電腦' : '手機'}上的 Spotify`;
    throw err;
  }
  remote.device = dev.name || ''; remote.deviceId = dev.id;
  return dev;
}

async function playRemote(card) {
  const body = { uris: [card.uri] };
  const send = () => api('/me/player/play', { method: 'PUT', query: { device_id: remote.deviceId }, body, quiet: true });
  try {
    if (!remote.deviceId) await pickDevice();
    try { await send(); } catch (e) {
      if (e.status !== 404) throw e; // 裝置不見了（App 被關掉等）→ 重新找一次
      remote.deviceId = null;
      await pickDevice();
      await send();
    }
    remote.ok = true; remote.playing = true; remote.uri = card.uri;
  } catch (e) {
    remote.playing = false;
    if (e.nodevice) toast(`${e.hint}：請先打開 Spotify App 播一下任何歌，再回來按播放（也可以到設定改播放裝置）`);
    else if (e.status === 403) { remote.ok = false; toast('這個帳號無法用 App 播放（需要 Premium），改用下方預覽播放器'); }
    else if (e.reason !== 'QUOTA_EXCEEDED') toast('播放失敗：' + e.message);
  }
  setPlayIcon(remote.playing); showRemote();
}
async function pauseRemote() {
  remote.playing = false; setPlayIcon(false); showRemote();
  await api('/me/player/pause', { method: 'PUT', quiet: true }).catch(() => {});
}

let embed = null, embedUri = null, userInteracted = false, paused = true;
window.onSpotifyIframeApiReady = (IFrameAPI) => {
  window.__IFrameAPI = IFrameAPI;
  syncPlayer();
};
let remoteTimer;
function syncPlayer() {
  const top = queue[0];
  // App 播放中：換卡片就換歌（或沒開自動播放就暫停）；牌堆空了就暫停
  if (remote.ok && remote.playing && remote.uri !== top?.uri) {
    clearTimeout(remoteTimer);
    if (top && settings.autoplay) { remote.uri = top.uri; remoteTimer = setTimeout(() => playRemote(top), 350); }
    else pauseRemote();
  }
  if (!top || !window.__IFrameAPI) return;
  if (!embed) {
    if (embed === false) return; // 建立中
    embed = false;
    window.__IFrameAPI.createController($('embed'), { uri: top.uri, width: '100%', height: 80 }, (ctrl) => {
      embed = ctrl; embedUri = top.uri;
      ctrl.addListener('playback_update', (e) => { paused = !!e.data?.isPaused; if (remote.ok !== true) setPlayIcon(!paused); });
      syncPlayer();
    });
    return;
  }
  if (embedUri !== top.uri) {
    embedUri = top.uri;
    embed.loadUri(top.uri);
    if (remote.ok !== true && settings.autoplay && userInteracted && !paused) setTimeout(() => { try { embed.play(); } catch { /* ignore */ } }, 250);
  }
}
function togglePlay() {
  userInteracted = true;
  const top = queue[0];
  if (!top) return;
  if (remote.ok !== false) {
    if (!hasPlayScope()) {
      // 舊的登入沒有播放權限：問一次要不要重新授權，不要就用預覽播放器
      if (confirm('要在你的 Spotify App 播放整首歌，需要重新登入授權一次「控制播放」。\n\n按「確定」重新登入；按「取消」改用下方的預覽播放器。')) { login(store.get('clientId', '')); return; }
      remote.ok = false;
    } else {
      if (remote.playing && remote.uri === top.uri) pauseRemote(); else playRemote(top);
      return;
    }
  }
  if (embed) embed.togglePlay();
}

/* ───────────── UI ───────────── */
function showSetup(err) {
  $('screen-main').classList.add('hidden');
  $('screen-setup').classList.remove('hidden');
  $('client-id').value = store.get('clientId', '');
  $('redirect-uri').textContent = REDIRECT_URI;
  const w = $('origin-warning');
  if (location.protocol === 'file:') { w.textContent = '請不要直接開檔案：Spotify 登入需要 http(s) 網址。請照 README 啟動本機伺服器後用 http://127.0.0.1:8080/ 開啟。'; w.classList.remove('hidden'); }
  else if (location.hostname === 'localhost') { w.textContent = 'Spotify 不接受 localhost，請改用 http://127.0.0.1:' + location.port + location.pathname + ' 開啟這個頁面。'; w.classList.remove('hidden'); }
  const e = $('setup-error');
  e.textContent = err || ''; e.classList.toggle('hidden', !err);
}

function banner(msg) { const b = $('banner'); b.textContent = msg; b.classList.remove('hidden'); }
let toastTimer;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), Math.max(2200, msg.length * 110));
}
function setDeckMessage(text, spinning, showRetry = false) {
  const box = $('deck-empty');
  if (text == null) return;
  $('deck-msg-text').textContent = text;
  box.querySelector('.spinner').classList.toggle('off', !spinning);
  $('retry-btn').classList.toggle('hidden', !showRetry);
}

const fmtDate = (d) => {
  const now = new Date(), local = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.max(0, Math.round((local - Date.parse(d)) / DAY));
  return days === 0 ? '今天發行' : days === 1 ? '昨天發行' : `${days} 天前發行`;
};

function cardEl(c, behind) {
  const el = document.createElement('div');
  el.className = 'card' + (behind ? ' behind' : '');
  el.dataset.id = c.id;
  el.innerHTML = `
    <div class="cover" style="background-image:url('${encodeURI(c.album.image)}')">
      <div class="badge">${c.reason}</div>
      <div class="stamp like">收藏</div><div class="stamp nope">跳過</div>
      <div class="info">
        <h2>${esc(c.name)}</h2>
        <div class="artists">${c.explicit ? '<span class="explicit">E</span>' : ''}${esc(c.artists.map((a) => a.name).join('、'))}</div>
        <div class="meta">${fmtDate(c.album.date)} · ${c.album.type === 'album' ? '專輯' : c.album.type === 'single' ? '單曲' : esc(c.album.type || '')}《${esc(c.album.name)}》${c.album.label ? ' · ' + esc(c.album.label) : ''}</div>
      </div>
    </div>`;
  return el;
}

let renderedTop = null;
function render() {
  const deck = $('deck');
  const top = queue[0], next = queue[1];
  // 只在卡片變動時重建 DOM
  const sig = (top?.id || '') + '|' + (next?.id || '');
  if (sig !== renderedTop) {
    renderedTop = sig;
    deck.querySelectorAll('.card').forEach((n) => n.remove());
    if (next) deck.appendChild(cardEl(next, true));
    if (top) { const el = cardEl(top, false); deck.appendChild(el); attachDrag(el); }
  }
  $('deck-empty').classList.toggle('hidden', !!top);
  if (!top) {
    if (filling) setDeckMessage('正在幫你找最近的新歌…', true);
    else if (Date.now() < quotaBlockedUntil) setDeckMessage('Spotify API 額度暫時用完，晚點再回來。', false, true);
    else setDeckMessage(`最近 ${settings.days} 天的新歌都滑完了！過幾天再來，或到設定加上風格關鍵字、開啟「全站新發行」。`, false, true);
  }
  for (const id of ['skip-btn', 'like-btn', 'play-btn']) $(id).disabled = !top;
  $('undo-btn').disabled = !swiped.length;
  const open = $('open-btn');
  if (top) open.href = `https://open.spotify.com/track/${top.id}`; else open.removeAttribute('href');
  const likes = likedList.length;
  $('stat').textContent = `已收藏 ${likes} · 待滑 ${queue.length}${filling ? '…' : ''}`;
  syncPlayer();
}

function flyOut(el, dir) {
  el.classList.add('anim');
  el.style.transform = `translate(${dir * 520}px, 40px) rotate(${dir * 24}deg)`;
  el.style.opacity = '0';
}
let busy = false;
function swipe(liked) {
  if (busy || !queue.length) return;
  userInteracted = true;
  busy = true;
  const el = $('deck').querySelector('.card:not(.behind)');
  if (el) flyOut(el, liked ? 1 : -1);
  setTimeout(() => { busy = false; decide(liked); }, 240);
}

function attachDrag(el) {
  let sx = 0, sy = 0, dx = 0, dy = 0, active = false;
  const like = el.querySelector('.stamp.like'), nope = el.querySelector('.stamp.nope');
  el.addEventListener('pointerdown', (e) => {
    if (busy) return;
    active = true; sx = e.clientX; sy = e.clientY; dx = dy = 0;
    el.setPointerCapture(e.pointerId); el.classList.remove('anim'); el.classList.add('dragging');
  });
  el.addEventListener('pointermove', (e) => {
    if (!active) return;
    dx = e.clientX - sx; dy = e.clientY - sy;
    el.style.transform = `translate(${dx}px, ${dy * 0.3}px) rotate(${dx / 18}deg)`;
    like.style.opacity = Math.max(0, Math.min(1, dx / 90));
    nope.style.opacity = Math.max(0, Math.min(1, -dx / 90));
  });
  const end = () => {
    if (!active) return;
    active = false; el.classList.remove('dragging');
    if (Math.abs(dx) > 100) { swipe(dx > 0); return; }
    el.classList.add('anim'); el.style.transform = ''; like.style.opacity = nope.style.opacity = 0;
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

/* drawer */
function openDrawer() { renderDrawer(); $('drawer').classList.remove('hidden'); $('scrim').classList.remove('hidden'); }
function closeDrawer() { $('drawer').classList.add('hidden'); $('scrim').classList.add('hidden'); }
function renderDrawer() {
  $('tab-liked').innerHTML = likedList.length
    ? likedList.map((t) => `<div class="row-item"><img src="${esc(t.thumb)}" alt=""><div class="t"><div>${esc(t.name)}</div><div class="s">${esc(t.artists)}</div></div><a class="ghost small" target="_blank" rel="noopener" href="https://open.spotify.com/track/${esc(t.id)}">開啟</a></div>`).join('')
    : '<div class="empty">還沒有收藏。<br>右滑或按愛心會直接加入 Spotify 的「已按讚的歌曲」。</div>';

  const arts = Object.values(model?.artists || {});
  const found = arts.filter((a) => a.l > 0).sort((x, y) => y.w - x.w).slice(0, 30);
  const top = arts.filter((a) => a.src === 'top' && a.w > 0).sort((x, y) => y.w - x.w).slice(0, 30);
  const muted = arts.filter(isMuted).slice(0, 20);
  const labels = Object.entries(model?.labels || {}).filter(([, l]) => l.w > 0).sort((x, y) => y[1].w - x[1].w).slice(0, 15);
  const srcName = { artist: '常聽歌手的新作', liked: '收藏後延伸', playlist: '同歌單的新歌', collab: '合作作品', label: '廠牌', genre: '曲風', fresh: '全站新發行' };
  const srcs = Object.entries(model?.sources || {}).filter(([, s]) => s.l + s.s > 0);
  const chips = (list, cls = '') => `<div class="chips">${list.map((n) => `<span class="chip ${cls}">${esc(n)}</span>`).join('') || '<span class="hint">（還沒有資料）</span>'}</div>`;
  $('tab-taste').innerHTML = `
    <p class="hint">推薦分數 = 來源基本分 × 該來源的收藏率 + 歌手喜好權重 + 廠牌權重 + 新鮮度。每次滑動都會更新這些權重。</p>
    <h3>滑出來的新喜好</h3>${chips(found.map((a) => `${a.n} ×${a.l}`), 'up')}
    <h3>原本就常聽</h3>${chips(top.map((a) => a.n))}
    <h3>喜歡的廠牌</h3>${chips(labels.map(([n, l]) => `${n} ×${l.l}`))}
    <h3>不再推薦（連續跳過 3 次）</h3>${chips(muted.map((a) => a.n), 'muted')}
    <h3>各推薦來源的收藏率</h3>${chips(srcs.map(([k, s]) => `${srcName[k] || k} ${s.l}/${s.l + s.s}`))}`;

  $('set-days').value = String(settings.days);
  $('set-autoplay').checked = settings.autoplay;
  $('set-playlist').checked = settings.playlist;
  $('set-genres').value = settings.genres;
  $('set-fresh').checked = settings.fresh;
  // 播放裝置清單（有播放權限才查）
  const sel = $('set-device');
  const fill = (list) => {
    const opts = [['', '自動：這台裝置']].concat(list.map((d) => [d.id, d.name + (d.is_active ? '（使用中）' : '')]));
    if (settings.deviceId && !list.some((d) => d.id === settings.deviceId)) opts.push([settings.deviceId, settings.deviceName + '（目前離線）']);
    sel.innerHTML = opts.map(([v, n]) => `<option value="${esc(v)}">${esc(n)}</option>`).join('');
    sel.value = settings.deviceId;
  };
  fill([]);
  if (hasPlayScope()) listDevices().then(fill, () => {});
}
function saveSettings(restart) {
  store.set('settings', settings);
  if (restart) restartDeck();
}
function restartDeck() {
  queue.length = 0;
  Object.assign(session, newSession());
  render();
  fillDeck();
}

function bindUI() {
  $('copy-redirect').onclick = () => navigator.clipboard?.writeText(REDIRECT_URI).then(() => toast('已複製'));
  $('login-btn').onclick = () => {
    const id = $('client-id').value.trim();
    if (!/^[0-9a-f]{32}$/i.test(id)) { showSetup('Client ID 應該是 32 碼的英數字串。'); return; }
    store.set('clientId', id);
    login(id);
  };
  $('like-btn').onclick = () => swipe(true);
  $('skip-btn').onclick = () => swipe(false);
  $('undo-btn').onclick = undo;
  $('play-btn').onclick = togglePlay;
  $('retry-btn').onclick = () => { quotaBlockedUntil = 0; $('banner').classList.add('hidden'); restartDeck(); };
  $('menu-btn').onclick = openDrawer;
  $('drawer-close').onclick = closeDrawer;
  $('scrim').onclick = closeDrawer;
  document.querySelectorAll('.tab').forEach((b) => {
    b.onclick = () => {
      document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
      for (const t of ['liked', 'taste', 'settings']) $('tab-' + t).classList.toggle('hidden', t !== b.dataset.tab);
    };
  });
  $('set-days').onchange = (e) => { settings.days = Number(e.target.value); saveSettings(true); };
  $('set-autoplay').onchange = (e) => { settings.autoplay = e.target.checked; saveSettings(false); };
  $('set-playlist').onchange = (e) => { settings.playlist = e.target.checked; saveSettings(false); };
  $('set-device').onchange = (e) => {
    settings.deviceId = e.target.value;
    settings.deviceName = settings.deviceId ? e.target.selectedOptions[0].textContent.replace(/（.*）$/, '') : '';
    remote.deviceId = null; // 下次播放重新挑裝置
    saveSettings(false);
    if (remote.playing && queue[0]) playRemote(queue[0]);
  };
  $('set-fresh').onchange = (e) => { settings.fresh = e.target.checked; saveSettings(true); };
  $('set-genres').onchange = (e) => { settings.genres = e.target.value; saveSettings(true); };
  $('logout-btn').onclick = logout;
  $('reset-btn').onclick = () => {
    if (!confirm('要清除學到的喜好與「已看過」紀錄嗎？（Spotify 裡已收藏的歌不會被動到）')) return;
    for (const k of ['model', 'seen', 'albumCache', 'liked', 'bestTrack']) store.del(k);
    location.reload();
  };
  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || $('screen-main').classList.contains('hidden')) return;
    if (e.key === 'ArrowRight') swipe(true);
    else if (e.key === 'ArrowLeft') swipe(false);
    else if (e.key === ' ') { e.preventDefault(); togglePlay(); }
    else if (e.key === 'z' || e.key === 'Z') undo();
  });
}

/* ───────────── 啟動 ───────────── */
async function main() {
  bindUI();
  try { await handleRedirect(); } catch (e) { showSetup(e.message); return; }
  if (!store.get('clientId', '') || !(await getToken().catch(() => null))) { showSetup(); return; }
  $('screen-setup').classList.add('hidden');
  $('screen-main').classList.remove('hidden');
  render();
  try {
    api('/me').then((me) => { $('whoami').textContent = me?.display_name ? `登入身分：${me.display_name}` : ''; }, () => {});
    // 品味模型每 7 天用最新的聆聽資料重建一次底，但保留滑動學到的權重
    if (!model || Date.now() - model.built > 7 * DAY) {
      const old = model;
      await buildModel();
      if (old) {
        for (const [id, a] of Object.entries(old.artists)) {
          if (a.l || a.s) { const e = (model.artists[id] ??= { n: a.n, w: 0, l: 0, s: 0, src: a.src }); e.l = a.l; e.s = a.s; e.w += a.l * 2.5 - a.s * 0.8; }
        }
        model.labels = old.labels; model.sources = old.sources;
        saveModel();
      }
    }
    await fillDeck();
  } catch (e) {
    console.error(e);
    if (e.reason !== 'QUOTA_EXCEEDED') setDeckMessage('無法讀取你的聆聽資料：' + e.message, false, true);
    render();
  }
}
main();
