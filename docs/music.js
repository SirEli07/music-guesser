// Songs come from Apple's free iTunes Search API, called straight from the host's phone.
// Every question uses a free 30-second preview clip, so nobody needs a music subscription.
// The API allows ~20 requests/minute, so results are cached and questions are prepared just ahead of time.

const region = (navigator.language.split('-')[1] || 'us').toLowerCase();
export const COUNTRY = /^[a-z]{2}$/.test(region) ? region : 'us';

const cache = new Map();
const inflight = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Apple refuses requests (HTTP 403) beyond ~20 a minute and then stays strict for a while,
// so stay under the limit instead of finding it: at most 18 requests in any 60 seconds.
const WINDOW = 60e3, MAX_PER_WINDOW = 18;
const sent = [];
let queue = Promise.resolve();
export const stats = { requests: 0, refused: 0, waitingSince: 0, artists: 0, failed: 0, lastError: '', viaRelay: 0 };
function slot() {
  const turn = queue.then(async () => {
    for (;;) {
      while (sent.length && Date.now() - sent[0] > WINDOW) sent.shift();
      if (sent.length < MAX_PER_WINDOW) { sent.push(Date.now()); return; }
      stats.waitingSince ||= Date.now();
      await sleep(sent[0] + WINDOW - Date.now() + 50);
    }
  });
  queue = turn.catch(() => {});
  return turn.then(() => { stats.waitingSince = 0; });
}

// Apple sometimes blocks a home network's lookups for a while (on iPhones that shows up as "Load failed").
// Then the same lookup goes through a free relay, which asks Apple from somewhere else.
const RELAY = 'https://r.jina.ai/';
let relayFirst = false, directFails = 0;
async function timed(url, opts = {}) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 20000); // phones on bad Wi-Fi can hang forever
  try { return await fetch(url, { ...opts, signal: ctl.signal }); } finally { clearTimeout(timer); }
}
async function direct(url) {
  const r = await timed(url);
  if (r.status === 403 || r.status === 429) { stats.refused++; throw Object.assign(new Error('Apple is busy'), { busy: true }); }
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
async function relayed(url) {
  const r = await timed(RELAY + url, { headers: { 'X-Return-Format': 'text' } });
  if (!r.ok) throw new Error('relay HTTP ' + r.status);
  const text = await r.text();
  const data = JSON.parse(text.slice(text.indexOf('{')));
  stats.viaRelay++;
  return data;
}
async function load(url) {
  if (relayFirst) { try { return await relayed(url); } catch { return direct(url); } }
  try { const d = await direct(url); directFails = 0; return d; } catch (e) {
    if (++directFails >= 2) relayFirst = true; // Apple keeps refusing this network: use the relay first from now on
    try { return await relayed(url); } catch { throw e; }
  }
}

function getJSON(url, tries = 3) {
  if (cache.has(url)) return Promise.resolve(cache.get(url));
  if (inflight.has(url)) return inflight.get(url); // same request already on its way
  const p = (async () => {
    for (let i = 0; i < tries; i++) {
      await slot();
      stats.requests++;
      try {
        const data = await load(url);
        cache.set(url, data);
        return data;
      } catch (e) {
        stats.lastError = e.name === 'AbortError' ? 'timed out' : e.busy ? 'Apple said busy' : `${e.name}: ${e.message}`.slice(0, 60);
        if (i === tries - 1) throw e;
        await sleep(e.busy ? 8000 : 1500 * (i + 1));
      }
    }
  })();
  inflight.set(url, p);
  p.finally(() => inflight.delete(url));
  return p;
}
const isCached = (url) => cache.has(url);

const itunes = (endpoint, params) =>
  getJSON(`https://itunes.apple.com/${endpoint}?` + new URLSearchParams({ country: COUNTRY, ...params }));

export function trackFrom(raw) {
  if (!raw || raw.kind !== 'song' || !raw.previewUrl) return null;
  return {
    id: raw.trackId, title: raw.trackName, artist: raw.artistName, artistId: raw.artistId,
    album: raw.collectionName || '', genre: raw.primaryGenreName || '', preview: raw.previewUrl,
    art: (raw.artworkUrl100 || '').replace('100x100bb', '400x400bb'),
  };
}
const tracks = (results) => results.map(trackFrom).filter(Boolean);

// "Song (feat. X) - Remastered" -> "song", so near-duplicates never appear as two options
export const baseTitle = (t) => t.toLowerCase().replace(/\s*[([].*?[)\]]/g, '').replace(/\s+-\s+.*$/, '').replace(/[^\p{L}\p{N} ]/gu, '').trim();
const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// ---------- search (for the "add songs" box)

export async function search(term) {
  const [songs, artists] = await Promise.all([
    itunes('search', { term, media: 'music', entity: 'song', limit: 8 }),
    itunes('search', { term, media: 'music', entity: 'musicArtist', limit: 3 }),
  ]);
  return {
    artists: artists.results.map((a) => ({ artist: a.artistName, genre: a.primaryGenreName })),
    songs: tracks(songs.results).map((t) => ({ title: t.title, artist: t.artist, art: t.art.replace('400x400', '100x100') })),
  };
}

// ---------- playlist links (Spotify / Apple Music), no login needed
// The playlist's public web page lists its songs. Browsers can't read other sites' pages
// directly, so it is fetched through a free public relay (several, in case one is down).

const RELAYS = [ // [address, how to unwrap the reply, extra headers]
  [(u) => `https://r.jina.ai/${u}`, (body) => body, { 'X-Return-Format': 'html' }],
  [(u) => `https://api.allorigins.win/get?url=${encodeURIComponent(u)}`, (body) => JSON.parse(body).contents || ''],
  [(u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`, (body) => body],
  [(u) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}`, (body) => body],
];

async function fetchPage(url) {
  let lastErr;
  for (const [relay, unwrap, headers] of RELAYS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const r = await fetch(relay(url), { signal: ctrl.signal, headers: headers || {} });
      clearTimeout(timer);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const html = unwrap(await r.text());
      if (html.length > 1000) return html;
      throw new Error('empty page');
    } catch (e) { lastErr = e; }
  }
  throw new Error("Couldn't load that link right now (" + (lastErr?.message || 'network') + '). Try again in a minute.');
}

// every object anywhere in `data` that passes `test`
function collect(data, test, out = []) {
  if (Array.isArray(data)) data.forEach((x) => collect(x, test, out));
  else if (data && typeof data === 'object') { if (test(data)) out.push(data); Object.values(data).forEach((x) => collect(x, test, out)); }
  return out;
}
const scriptJSON = (html, re) => { const m = html.match(re); try { return m ? JSON.parse(m[1]) : null; } catch { return null; } };

export function parsePlaylistLink(text) {
  const url = (String(text).match(/https?:\/\/\S+/) || [])[0];
  if (!url) return null;
  const sp = url.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:embed\/)?(playlist|album|artist)\/([A-Za-z0-9]+)/);
  if (sp) return { service: 'spotify', page: `https://open.spotify.com/embed/${sp[1]}/${sp[2]}` };
  if (/spotify\.link\/|spotify\.app\.link\//.test(url)) return { service: 'spotify', page: url, short: true };
  if (/music\.apple\.com\/.+\/(playlist|album)\//.test(url)) return { service: 'apple', page: url.split('?')[0] };
  return null;
}

export async function importPlaylist(text) {
  let link = parsePlaylistLink(text);
  if (!link) throw new Error('Paste a Spotify or Apple Music playlist link.');
  let html = await fetchPage(link.page);
  if (link.short) { // spotify.link/… short links: find the real playlist address in the page
    const real = parsePlaylistLink((html.match(/https:\/\/open\.spotify\.com\/[^"'\s<>]+/) || [])[0] || '');
    if (!real || real.short) throw new Error("Couldn't open that Spotify link. Try “Copy link” again.");
    link = real;
    html = await fetchPage(link.page);
  }
  let songs = [];
  if (link.service === 'spotify') {
    const data = scriptJSON(html, /<script id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s);
    songs = collect(data, (o) => typeof o.uri === 'string' && o.uri.startsWith('spotify:track:') && o.title && o.subtitle)
      .map((t) => ({ title: t.title, artist: t.subtitle.split(',')[0].trim() }));
  } else {
    const data = scriptJSON(html, /<script[^>]*id="serialized-server-data"[^>]*>(.*?)<\/script>/s);
    songs = collect(data, (o) => typeof o.title === 'string' && typeof o.artistName === 'string')
      .map((t) => ({ title: t.title, artist: t.artistName }));
    if (!songs.length) { // fallback: structured data block
      const ld = scriptJSON(html, /<script[^>]*type="application\/ld\+json"[^>]*>(.*?)<\/script>/s);
      const by = ld?.byArtist?.name || '';
      songs = (ld?.track || []).map((t) => ({ title: t.name, artist: t.byArtist?.name || by })).filter((t) => t.artist);
    }
  }
  const seen = new Set();
  songs = songs.filter((s) => { const k = (s.title + '|' + s.artist).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  if (!songs.length) throw new Error("That playlist looks empty or private. Make sure it's shared publicly.");
  return { service: link.service, songs };
}

// ---------- song pools

// Popular = Apple's overall top songs plus the top songs of the big genres (~500 songs).
// The overall chart loads first so the game can start; genre charts are added in the background.
const CHARTS = ['', 14, 18, 6, 21, 15, 20, 17, 12]; // all, pop, hip-hop, country, rock, R&B, alternative, dance, latin
const popular = { list: [], ids: new Set(), loaded: new Set() };
async function loadChart(genre) {
  if (popular.loaded.has(genre)) return;
  const feed = await getJSON(`https://itunes.apple.com/${COUNTRY}/rss/topsongs/limit=100${genre ? '/genre=' + genre : ''}/json`);
  const ids = (feed.feed.entry || []).map((e) => e.id.attributes['im:id']).filter((id) => !popular.ids.has(+id));
  if (ids.length) for (const t of tracks((await itunes('lookup', { id: ids.join(',') })).results)) {
    if (!popular.ids.has(t.id)) { popular.ids.add(t.id); popular.list.push(t); }
  }
  popular.loaded.add(genre);
}
export async function popularTracks() {
  if (!popular.list.length) await loadChart('');
  return popular.list;
}
let loadingCharts = null;
export function loadMoreCharts() { // fire and forget; uses spare request budget
  loadingCharts ||= (async () => { for (const g of CHARTS) { try { await loadChart(g); } catch { /* try next */ } } })();
  return loadingCharts;
}

const WORDS = ['love', 'night', 'fire', 'rain', 'heart', 'summer', 'dance', 'road', 'blue', 'gold', 'dream', 'light', 'home',
  'girl', 'baby', 'river', 'moon', 'city', 'wild', 'sun', 'time', 'money', 'angel', 'ghost', 'ocean', 'train', 'radio', 'dark',
  'sweet', 'run', 'paradise', 'honey', 'storm', 'electric', 'forever', 'lonely', 'highway', 'star', 'midnight', 'rose'];
const GENRES = ['rock', 'pop', 'hip hop', 'country', 'r&b', 'indie', 'jazz', 'soul', 'funk', 'electronic', 'reggae', 'latin',
  'folk', 'punk', 'disco', 'blues', 'metal', 'alternative'];

export async function randomTrack(used) {
  for (let i = 0; i < 4; i++) {
    const term = pick(WORDS) + (Math.random() < 0.5 ? ' ' + pick(GENRES) : '');
    const pool = tracks((await itunes('search', { term, media: 'music', entity: 'song', limit: 200 })).results).filter((t) => !used.has(t.id));
    if (pool.length) return pick(pool);
  }
  throw new Error("couldn't find a random song");
}

const artistSongs = async (id) => tracks((await itunes('lookup', { id, entity: 'song', limit: 100 })).results);

// Up to 200 songs credited to this artist (one request, cached). Used both to find a
// favorite song and as the pool of wrong answers, so a Blend question usually costs 0–1 requests.
const poolParams = (name) => ({ term: name, media: 'music', entity: 'song', attribute: 'artistTerm', limit: 200 });
const poolUrl = (name) => `https://itunes.apple.com/search?` + new URLSearchParams({ country: COUNTRY, ...poolParams(name) });
export const artistReady = (name) => isCached(poolUrl(name));
// Background lookups (lobby warm-up) may only use half the per-minute budget, so a game that
// starts right away always has room for its own lookups. Returns false when it held back.
const SPARE = MAX_PER_WINDOW / 2;
function usedThisWindow() { while (sent.length && Date.now() - sent[0] > WINDOW) sent.shift(); return sent.length; }
// Artists whose lookup failed are skipped for 2 minutes (not forever: it may have been a network blip).
const failedAt = new Map();
const failed = { has: (name) => Date.now() - (failedAt.get(name) || 0) < 120e3, add: (name) => failedAt.set(name, Date.now()) };
export const artistTried = (name) => failed.has(name) || artistReady(name);
export async function prefetchArtist(name) {
  if (artistTried(name)) return true;
  if (usedThisWindow() >= SPARE || stats.waitingSince) return false;
  try { await artistPool(name, 1); stats.artists++; } catch { failed.add(name); stats.failed++; } // don't retry a failing artist forever
  return true;
}
async function artistPool(name, tries) {
  return poolFrom(name, tracks((await getJSON(poolUrl(name), tries)).results));
}
function poolFrom(name, res) {
  const want = norm(name);
  const credited = (t) => norm(t.artist) === want || t.artist.toLowerCase().split(/\s*(?:,|&|\bx\b|feat\.?|with)\s*/).some((a) => norm(a) === want);
  const real = (t) => !/instrumental|karaoke|sped up|slowed|a cappella|acapella/i.test(t.title);
  const pool = res.filter((t) => credited(t) && real(t));
  return pool.length ? pool : res.filter((t) => norm(t.artist).includes(want));
}

const sameSong = (a, b) => { const x = baseTitle(a), y = baseTitle(b); return x && y && (x === y || x.startsWith(y + ' ') || y.startsWith(x + ' ')); };

/**
 * A favorite → { track, pool, exact }. `exact` is false when the song itself isn't in Apple's
 * catalog (e.g. brand-new or unreleased) and another song by the same artist was used instead.
 * `deep` allows one extra search for songs outside the artist's top 200.
 */
/** Without any network: 'ready' (song found, plays instantly), 'missing' (artist looked up, song not
 *  in Apple's catalog), or 'unknown' (artist not looked up yet). Used for the lobby's readiness bar. */
const favMemo = new Map();
export function favStatus(fav) {
  const url = poolUrl(fav.artist);
  if (failed.has(fav.artist)) return 'missing';
  if (!cache.has(url)) return 'unknown';
  const key = fav.artist + '\n' + fav.title;
  if (!favMemo.has(key)) {
    const pool = poolFrom(fav.artist, tracks(cache.get(url).results));
    favMemo.set(key, (fav.title ? pool.some((t) => sameSong(t.title, fav.title)) : pool.length > 0) ? 'ready' : 'missing');
  }
  return favMemo.get(key);
}

export async function resolveFavorite(fav, { deep = true } = {}) {
  const pool = await artistPool(fav.artist);
  let searched = false;
  if (fav.title) {
    let track = pool.find((t) => sameSong(t.title, fav.title));
    if (!track && deep) {
      searched = true;
      const res = tracks((await itunes('search', { term: `${fav.artist} ${baseTitle(fav.title)}`, media: 'music', entity: 'song', limit: 10 })).results);
      track = res.find((t) => sameSong(t.title, fav.title) && norm(t.artist).includes(norm(fav.artist).slice(0, 5)));
    }
    if (track) return { track, pool, exact: true, searched };
  }
  return pool.length ? { track: pick(pool.slice(0, 40)), pool, exact: !fav.title, searched } : null;
}

// ---------- questions: the answer + 3 songs by the same artist (topped up with same-genre songs)

async function distractors(answer, n = 3, hint = []) {
  const taken = new Set([baseTitle(answer.title)]);
  const out = [];
  const take = (pool) => {
    for (const t of shuffle([...pool])) {
      if (out.length >= n) return;
      const b = baseTitle(t.title);
      if (b && !taken.has(b)) { taken.add(b); out.push(t); }
    }
  };
  take(hint.filter((t) => t.artist === answer.artist)); // same credited artist first, so the artist line doesn't give it away
  if (out.length < n) {
    try {
      const songs = await artistSongs(answer.artistId);
      take(songs.filter((t) => t.artist === answer.artist));
      take(songs.filter((t) => t.artistId === answer.artistId));
    } catch { /* fall through to genre */ }
  }
  if (out.length < n && answer.genre) {
    try { take(tracks((await itunes('search', { term: answer.genre, media: 'music', entity: 'song', limit: 100 })).results)); } catch { /* */ }
  }
  if (out.length < n) take(await popularTracks());
  return out.slice(0, n);
}

export async function makeQuestion(answer, pool = []) {
  const options = shuffle([...(await distractors(answer, 3, pool)), answer]);
  return { answer, options: options.map((o) => ({ title: o.title, artist: o.artist })), correct: options.indexOf(answer) };
}
