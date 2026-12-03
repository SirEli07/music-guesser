// Music Guesser relay — a tiny Cloudflare Worker (free plan).
// Browsers aren't allowed to read other sites' pages, so the game asks this relay to fetch
// public playlist pages (Spotify, Apple Music, Amazon Music) and Apple's song search for it.
// It only works for the game's own website and only for those music sites, so nobody else
// can use it as a general-purpose proxy.
//
// Use: GET https://<your-worker>.workers.dev/?url=<encoded address>

const ORIGINS = [
  'https://sireli07.github.io',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
];

const HOSTS = [
  'itunes.apple.com', 'music.apple.com',
  'open.spotify.com', 'spotify.link', 'spotify.app.link',
  'music.amazon.com', 'music.amazon.co.uk', 'music.amazon.ca', 'music.amazon.com.au', 'music.amazon.de',
  'www.amazon.com', 'amazon.com', 'a.co', 'amzn.to',
];

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin') || '';
    const allowed = ORIGINS.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': allowed ? origin : ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Expose-Headers': 'X-Final-URL',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return new Response('GET only', { status: 405, headers: cors });
    if (!allowed) return new Response('Not allowed from this site', { status: 403, headers: cors });

    let target;
    try { target = new URL(new URL(request.url).searchParams.get('url') || ''); }
    catch { return new Response('Add ?url=', { status: 400, headers: cors }); }
    if (target.protocol !== 'https:' || !HOSTS.includes(target.hostname)) {
      return new Response('That site is not on the list', { status: 403, headers: cors });
    }

    const isSearch = target.hostname === 'itunes.apple.com';
    const res = await fetch(target.toString(), {
      headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9' },
      redirect: 'follow',
      // Apple's search results barely change: keep them an hour so repeat games ask Apple less
      cf: isSearch ? { cacheTtl: 3600, cacheEverything: true } : { cacheTtl: 300 },
    });
    const headers = new Headers(cors);
    headers.set('Content-Type', res.headers.get('Content-Type') || 'text/plain');
    headers.set('X-Final-URL', res.url);
    return new Response(res.body, { status: res.status, headers });
  },
};
