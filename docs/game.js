// The game itself. It runs only on the HOST's phone; other phones send it actions and get state back.
import * as music from './music.js?v=3';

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
    this.reset();
  }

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

  // ---- song preparation: keep up to 2 questions ready ahead of time

  async prepLoop(gen) {
    let failures = 0;
    while (gen === this.gen && !['lobby', 'final'].includes(this.phase)) {
      if (this.ready.length >= 2 || this.prepared >= this.settings.rounds) { await sleep(400); continue; }
      try {
        let pick;
        try { pick = await this.pickAnswer(); }
        catch (e) { // Blend couldn't find a playable favorite: use a chart song rather than stalling
          if (this.settings.mode !== 'blend') throw e;
          console.warn('blend fallback to popular', e);
          pick = { answer: await this.popularAnswer() };
        }
        const q = await music.makeQuestion(pick.answer, pick.pool);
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
    const pool = (await music.popularTracks()).filter((t) => !this.used.has(t.id));
    return pool[Math.floor(Math.random() * pool.length)];
  }

  /** → { answer, pool? } where pool is a list of songs by the same artist (for wrong answers) */
  async pickAnswer() {
    const used = this.used;
    if (this.settings.mode === 'popular') return { answer: await this.popularAnswer() };
    if (this.settings.mode === 'random') return { answer: await music.randomTrack(used) };
    // blend: take turns between players who added songs
    const fans = [...this.players.values()].filter((p) => p.favs.length).sort((a, b) => a.order - b.order);
    const k = this.prepared % fans.length;
    for (let i = 0; i < fans.length; i++) {
      const favs = [...fans[(k + i) % fans.length].favs].sort(() => Math.random() - 0.5).slice(0, 4);
      for (const fav of favs) {
        let r = null;
        try { r = await music.resolveFavorite(fav); } catch (e) { console.warn('resolve failed', fav, e); }
        if (r && !used.has(r.track.id)) return { answer: r.track, pool: r.pool };
      }
    }
    throw new Error('no playable favorites');
  }

  // ---- round flow

  beginRound() {
    this.q = this.ready.shift();
    this.roundN++;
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
      })),
    };
    if ((this.phase === 'round' || this.phase === 'reveal') && this.q) {
      s.round = {
        n: this.roundN, total: this.settings.rounds, preview: this.q.answer.preview, options: this.q.options,
        startAt: this.startAt, deadline: this.deadline, myChoice: p.answer ? p.answer.choice : null, guessTime: this.settings.guessTime,
      };
    }
    if (this.phase === 'reveal') {
      const a = this.q.answer;
      s.reveal = { correct: this.q.correct, title: a.title, artist: a.artist, album: a.album, art: a.art, endAt: this.revealEnd };
    }
    if (this.phase === 'loading') s.round = { n: this.roundN, total: this.settings.rounds };
    return s;
  }

  broadcast() {
    for (const p of this.players.values()) if (p.connected && p.send) p.send(this.viewFor(p));
  }
}

function cleanFavs(favs) {
  return (Array.isArray(favs) ? favs : []).slice(0, 1000).map((f) => ({
    artist: String(f?.artist || '').trim().slice(0, 80), title: String(f?.title || '').trim().slice(0, 120),
  })).filter((f) => f.artist);
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v || a));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
