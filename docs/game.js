// The game itself. It runs only on the HOST's phone; other phones send it actions and get state back.
import * as music from './music.js?v=12';

const COUNTDOWN_MS = 3500; // "3, 2, 1" before each song (phones buffer the clip meanwhile)
const REVEAL_MS = 2000;    // song keeps playing this long after everyone answers
const MODES = ['blend', 'popular', 'random'];

export class Game {
  constructor() {
    this.players = new Map(); // pid -> player
    this.order = 0;
    this.hostId = null;
    this.settings = { mode: 'popular', guessTime: 15, rounds: 10 };
    this.message = null;
    this.recent = loadRecent(); // songs played in recent games on this phone, to avoid repeats
    this.decks = new Map();     // pid -> this session's shuffled order of that player's songs (Blend)
    this.reset();
    this.warmLoop();
  }

  // While the lobby is open (and slowly during games), look up the artists in everyone's
  // song lists ahead of time, using spare request budget. Later Blend questions then need no lookups.
  async warmLoop() {
    let turn = 0;
    while (!this.stopped) {
      await sleep(this.phase === 'lobby' ? 4000 : 9000); // music.prefetchArtist itself keeps half of Apple's limit free
      if (this.phase !== 'lobby' && this.ready.length < 2) continue; // game prep comes first
      const fans = [...this.players.values()].filter((p) => p.favs.length).sort((a, b) => a.order - b.order);
      for (let i = 0; i < fans.length; i++) {
        const p = fans[(turn + i) % fans.length];
        const upcoming = this.deckFor(p).find((f) => !music.artistTried(f.artist)); // the next songs this player's deck will deal
        if (!upcoming) continue;
        const artist = upcoming.artist;
        try { if (await music.prefetchArtist(artist) && this.phase === 'lobby') this.broadcast(); } // update the readiness bar
        catch (e) { console.warn('warm-up', e); } // never let one bad lookup stop the warm-up
        break;
      }
      turn++;
    }
  }

  stop() { this.stopped = true; this.reset(); }

  reset() {
    this.gen = Math.random(); // invalidates timers / song prep from an older match
    this.phase = 'lobby';
    this.roundN = 0;
    this.ready = [];
    this.prepared = 0;
    this.used = new Set();
    this.q = null;
    this.startAt = this.deadline = this.revealEnd = 0;
  }

  // ---- players

  addPlayer(pid, name, favs, send) {
    let p = this.players.get(pid);
    if (!p) {
      p = { id: pid, order: ++this.order, score: 0, answer: null, last: null };
      this.players.set(pid, p);
    }
    p.name = String(name || 'Player').slice(0, 20);
    p.favs = cleanFavs(favs);
    p.send = send;
    p.connected = true;
    if (!this.hostId) this.hostId = pid;
    this.broadcast();
  }

  setConnected(pid, on) {
    const p = this.players.get(pid);
    if (!p || p.connected === on) return;
    p.connected = on;
    if (!on && this.phase === 'lobby') this.players.delete(pid);
    this.broadcast();
    if (!on && this.phase === 'round') this.maybeReveal();
  }

  // ---- actions (from any phone)

  action(pid, msg) {
    const p = this.players.get(pid);
    if (!p) return { ok: false, error: 'Not in this game' };
    const isHost = pid === this.hostId;
    switch (msg.type) {
      case 'favorites':
        p.favs = cleanFavs(msg.favs);
        this.broadcast();
        return { ok: true };

      case 'settings': {
        if (!isHost || this.phase !== 'lobby') break;
        const s = msg.settings || {};
        if (MODES.includes(s.mode)) this.settings.mode = s.mode;
        if (s.mode === 'popular') music.loadMoreCharts();
        if (s.guessTime) this.settings.guessTime = clamp(+s.guessTime, 5, 30);
        if (s.rounds) this.settings.rounds = clamp(+s.rounds, 3, 30);
        this.broadcast();
        return { ok: true };
      }

      case 'start':
        if (!isHost || this.phase !== 'lobby') break;
        if (this.settings.mode === 'blend' && ![...this.players.values()].some((x) => x.favs.length))
          return { ok: false, error: 'Blend needs at least one player with songs added.' };
        this.reset();
        for (const x of this.players.values()) { x.score = 0; x.answer = null; x.last = null; }
        this.phase = 'loading';
        this.message = null;
        this.prepLoop(this.gen);
        if (this.settings.mode === 'popular') music.loadMoreCharts();
        this.broadcast();
        return { ok: true };

      case 'answer': {
        if (this.phase !== 'round' || p.answer) break;
        const t = Date.now();
        if (t < this.startAt - 300 || t > this.deadline + 800) return { ok: false, error: 'Too late' };
        const total = this.settings.guessTime * 1000;
        const elapsed = clamp(t - this.startAt, 0, total);
        const correct = +msg.choice === this.q.correct;
        const points = correct ? Math.max(100, Math.round(1000 - (900 * elapsed) / total)) : 0;
        p.answer = { choice: +msg.choice, points, ms: elapsed };
        this.broadcast();
        this.maybeReveal();
        return { ok: true };
      }

      case 'lobby':
        if (!isHost || !['final', 'loading'].includes(this.phase)) break;
        this.reset();
        this.broadcast();
        return { ok: true };
    }
    return { ok: false };
  }

  // ---- song preparation: keep up to 3 questions ready ahead of time

  async prepLoop(gen) {
    let failures = 0;
    while (gen === this.gen && !['lobby', 'final'].includes(this.phase)) {
      if (this.ready.length >= 3 || this.prepared >= this.settings.rounds) { await sleep(400); continue; }
      try {
        let pick;
        try { pick = await this.pickAnswer(); }
        catch (e) { // Blend couldn't find a playable favorite: try once more, then use a chart song rather than stalling
          if (this.settings.mode !== 'blend') throw e;
          try { pick = await this.pickAnswer(); } catch { /* use the charts */ }
        }
        if (!pick) {
          console.warn('blend fallback to popular');
          pick = { answer: await this.popularAnswer(), from: { chart: true } };
        }
        const q = await music.makeQuestion(pick.answer, pick.pool);
        q.from = pick.from || null;
        if (gen !== this.gen) return;
        this.used.add(q.answer.id);
        this.ready.push(q);
        this.prepared++;
        failures = 0;
        if (this.phase === 'loading') this.beginRound();
      } catch (e) {
        console.warn('song prep failed', e);
        if (++failures >= 6 && gen === this.gen) {
          this.reset();
          this.message = "Couldn't load songs. Check the host's internet connection and try again.";
          this.broadcast();
          return;
        }
        await sleep(2000);
      }
    }
  }

  async popularAnswer() {
    const all = (await music.popularTracks()).filter((t) => !this.used.has(t.id));
    const fresh = all.filter((t) => !this.recent.has(t.id)); // skip songs from recent games when possible
    const pool = fresh.length >= 15 ? fresh : all;
    return pool[Math.floor(Math.random() * pool.length)];
  }

  /** → { answer, pool?, from? } — pool is songs by the same artist (for wrong answers) */
  async pickAnswer() {
    const used = this.used;
    if (this.settings.mode === 'popular') return { answer: await this.popularAnswer() };
    if (this.settings.mode === 'random') return { answer: await music.randomTrack(new Set([...used, ...this.recent])) };
    // blend: take turns between players who added songs
    const fans = [...this.players.values()].filter((p) => p.favs.length).sort((a, b) => a.order - b.order);
    const k = this.prepared % fans.length;
    for (let i = 0; i < fans.length; i++) {
      const p = fans[(k + i) % fans.length];
      const deck = this.deckFor(p);
      // look at the next 12 cards of this player's shuffled deck (skipping artists Apple couldn't find);
      // artists already looked up cost nothing, so those go first; at most 3 new lookups
      const next = deck.filter((f) => music.artistReady(f.artist) || !music.artistTried(f.artist)).slice(0, 12);
      const order = [...next.filter((f) => music.artistReady(f.artist)), ...next.filter((f) => !music.artistReady(f.artist))];
      // preference: their exact song > a song by their artist > the same but played in a recent game
      let fallback = null, stale = null, lookups = 0, deep = 0;
      for (const fav of order) {
        if (!music.artistReady(fav.artist) && ++lookups > 3) break;
        let r = null;
        try { r = await music.resolveFavorite(fav, { deep: !!fav.title && deep < 2 }); } catch (e) { console.warn('resolve failed', fav, e); }
        if (r?.searched) deep++;
        if (!r || used.has(r.track.id)) { toBottom(deck, fav); continue; }
        const pick = { answer: r.track, pool: r.pool, from: { name: p.name, exact: r.exact }, fav };
        if (this.recent.has(r.track.id)) { if (!stale || (r.exact && !stale.from.exact)) stale = pick; toBottom(deck, fav); continue; }
        if (r.exact) return this.played(deck, pick);
        fallback ||= pick;
      }
      if (fallback || stale) return this.played(deck, fallback || stale);
    }
    throw new Error('no playable favorites');
  }

  // Each player's songs as a deck, shuffled fresh every session. Songs played in recent games go to the
  // bottom, and a played card leaves the deck, so nothing repeats until the deck runs out (even across
  // "Play again"). The lobby looks up artists in deck order, so the first questions need no waiting.
  deckFor(p) {
    let d = this.decks.get(p.id);
    if (!d || d.src !== p.favs) {
      const recent = loadRecentFavs(), fresh = [], old = [];
      for (const f of p.favs) (recent.has(favKey(f)) ? old : fresh).push(f);
      d = { src: p.favs, list: [...shuffle(fresh), ...shuffle(old)] };
      this.decks.set(p.id, d);
    }
    if (!d.list.length) d.list = shuffle([...p.favs]); // played them all: reshuffle
    return d.list;
  }

  played(deck, pick) {
    const i = deck.indexOf(pick.fav);
    if (i >= 0) deck.splice(i, 1);
    rememberFav(pick.fav);
    return pick;
  }

  // ---- round flow

  beginRound() {
    this.q = this.ready.shift();
    this.roundN++;
    rememberRecent(this.recent, this.q.answer.id);
    this.phase = 'round';
    this.startAt = Date.now() + COUNTDOWN_MS;
    this.deadline = this.startAt + this.settings.guessTime * 1000;
    for (const p of this.players.values()) p.answer = null;
    const gen = this.gen, n = this.roundN;
    setTimeout(() => { if (gen === this.gen && this.phase === 'round' && this.roundN === n) this.reveal(); }, this.deadline - Date.now());
    this.broadcast();
  }

  maybeReveal() {
    const live = [...this.players.values()].filter((p) => p.connected);
    if (live.length && live.every((p) => p.answer)) this.reveal();
  }

  reveal() {
    this.phase = 'reveal';
    for (const p of this.players.values()) {
      if (p.answer) { p.score += p.answer.points; p.last = { ...p.answer, correct: p.answer.points > 0 }; }
      else p.last = { choice: null, points: 0, correct: false };
    }
    this.revealEnd = Math.max(Date.now(), this.startAt) + REVEAL_MS;
    const gen = this.gen, n = this.roundN;
    setTimeout(() => this.afterReveal(gen, n), this.revealEnd - Date.now());
    this.broadcast();
  }

  afterReveal(gen, n) {
    if (gen !== this.gen || this.roundN !== n) return;
    if (this.roundN >= this.settings.rounds) this.phase = 'final';
    else if (this.ready.length) return this.beginRound();
    else this.phase = 'loading';
    this.broadcast();
  }

  // ---- what each phone sees

  viewFor(p) {
    const s = {
      you: p.id, hostId: this.hostId, phase: this.phase, settings: this.settings, message: this.message,
      players: [...this.players.values()].sort((a, b) => a.order - b.order).map((x) => ({
        id: x.id, name: x.name, score: x.score, connected: x.connected, favCount: x.favs.length,
        answered: !!x.answer, last: this.phase === 'lobby' ? null : x.last,
        ...(this.phase === 'lobby' && x.favs.length ? { prep: prepOf(x.favs) } : {}),
      })),
    };
    if ((this.phase === 'round' || this.phase === 'reveal') && this.q) {
      s.round = {
        n: this.roundN, total: this.settings.rounds, preview: this.q.answer.preview, options: this.q.options,
        startAt: this.startAt, deadline: this.deadline, myChoice: p.answer ? p.answer.choice : null, guessTime: this.settings.guessTime,
        next: this.ready[0]?.answer.preview || null, // phones start downloading the next song early
        art: this.q.answer.art, nextArt: this.ready[0]?.answer.art || null, // and the covers, so reveals show instantly
      };
    }
    if (this.phase === 'reveal') {
      const a = this.q.answer;
      s.reveal = { correct: this.q.correct, title: a.title, artist: a.artist, album: a.album, art: a.art, endAt: this.revealEnd, from: this.q.from };
    }
    if (this.phase === 'lobby') s.lookups = { artists: music.stats.artists, failed: music.stats.failed, refused: music.stats.refused, error: music.stats.lastError, relay: music.stats.viaRelay };
    if (this.phase === 'loading') s.round = { n: this.roundN, total: this.settings.rounds, busy: !!music.stats.waitingSince };
    return s;
  }

  broadcast() {
    for (const p of this.players.values()) {
      if (!p.connected || !p.send) continue;
      try { p.send(this.viewFor(p)); } catch (e) { console.warn('send failed', p.name, e); } // one bad connection must not stop the game
    }
  }
}

// How many of a player's songs can be played without waiting on Apple. A player is "done" with
// 3 ready songs (enough for the first questions), or once every one of their artists was looked up.
export const READY_TARGET = 3;
function prepOf(favs) {
  let ready = 0, unknown = 0;
  const artists = new Set();
  for (const f of favs) {
    const s = music.favStatus(f);
    if (s === 'ready') ready++; else if (s === 'unknown') unknown++;
    if (s !== 'unknown' && music.artistReady(f.artist)) artists.add(f.artist);
  }
  const score = Math.max(ready, artists.size); // either is enough to start without waiting
  return { ready: Math.min(score, READY_TARGET), done: score >= READY_TARGET || unknown === 0 };
}

function cleanFavs(favs) {
  return (Array.isArray(favs) ? favs : []).slice(0, 1000).map((f) => ({
    artist: String(f?.artist || '').trim().slice(0, 80), title: String(f?.title || '').trim().slice(0, 120),
  })).filter((f) => f.artist);
}
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const toBottom = (deck, card) => { const i = deck.indexOf(card); if (i >= 0) deck.push(deck.splice(i, 1)[0]); };
const favKey = (f) => (f.artist + '|' + f.title).toLowerCase();
function loadRecentFavs() {
  try { return new Set(JSON.parse(localStorage.getItem('mg_recent_favs')) || []); } catch { return new Set(); }
}
function rememberFav(f) {
  const set = loadRecentFavs(), k = favKey(f);
  set.delete(k); set.add(k);
  try { localStorage.setItem('mg_recent_favs', JSON.stringify([...set].slice(-400))); } catch { /* storage full */ }
}
function loadRecent() {
  try { return new Set(JSON.parse(localStorage.getItem('mg_recent')) || []); } catch { return new Set(); }
}
function rememberRecent(set, id) {
  set.delete(id); set.add(id);
  const list = [...set].slice(-200);
  try { localStorage.setItem('mg_recent', JSON.stringify(list)); } catch { /* storage full */ }
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v || a));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
