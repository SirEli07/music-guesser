// Music Guesser — UI. One phone hosts (runs game.js), the others join with a 4-letter code.
import { Game } from './game.js?v=14';
import { hostSession, joinSession, cleanCode } from './net.js?v=14';
import * as music from './music.js?v=14';

// Shown faintly at the bottom of every screen. Bump with every release (also the ?v= tags and sw.js cache name).
const VERSION = 14;
document.getElementById('ver').textContent = 'v' + VERSION;

// The Apple Music import uses an iOS Shortcut (free; reads the library on the phone itself).
const SHORTCUT_NAME = 'Music Guesser';
// An iCloud link (https://www.icloud.com/shortcuts/…) installs in one tap. Until one is set, the
// signed file is downloaded instead and opened from Safari's downloads.
const SHORTCUT_ICLOUD = '';
const SHORTCUT_URL = SHORTCUT_ICLOUD || './Music%20Guesser.shortcut';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};
const randStr = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
if (!LS.get('mg_pid')) LS.set('mg_pid', randStr(16));
const PID = LS.get('mg_pid');
const app = $('#app');
const appUrl = () => location.origin + location.pathname;

let S = null;            // game state from the host
let session = null;      // hostSession or joinSession
let isHosting = false;
let roomCode = null;
let overlay = null;      // 'songs' when the song picker is open
let screen = null;
let pendingChoice = null;
let awaitingPaste = false;
const serverNow = () => (session ? session.serverNow() : Date.now());

const MODES = {
  blend: ['Blend', "Answers come from everyone's songs, taking turns between players."],
  popular: ['Popular', 'Songs from the current top charts.'],
  random: ['Random', 'Anything goes. The hardest mode.'],
};

// ------------------------------------------------------------------ small helpers

function toast(msg, ms = 2800) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), ms);
}
let bannerTimer = null;
function banner(msg) { const b = $('#banner'); b.textContent = msg || ''; b.classList.toggle('show', !!msg); }

async function act(msg) {
  if (!session) return { ok: false };
  const r = await session.action(msg);
  if (!r.ok && r.error) toast(r.error);
  return r;
}

function avatar(name) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `<div class="avatar" style="background:hsl(${h} 70% 55%)">${esc(name.slice(0, 1).toUpperCase())}</div>`;
}
const me = () => S?.players.find((p) => p.id === S.you);
const isHost = () => S && S.hostId === S.you;

function loadScript(src) {
  return new Promise((res, rej) => {
    if ([...document.scripts].some((s) => s.src === src)) return res();
    const sc = document.createElement('script');
    sc.src = src; sc.onload = res; sc.onerror = rej;
    document.head.appendChild(sc);
  });
}

let wakeLock = null;
async function keepAwake() {
  try { if (session && !wakeLock) { wakeLock = await navigator.wakeLock?.request('screen'); wakeLock?.addEventListener('release', () => { wakeLock = null; }); } } catch { /* unsupported */ }
}

// ------------------------------------------------------------------ my songs (favorites)

const mySongs = () => LS.get('mg_songs', []);
function saveSongs(list) {
  const seen = new Set();
  list = list.filter((x) => { const k = (x.title + '|' + x.artist).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  LS.set('mg_songs', list.slice(0, 1000));
  if (session) act({ type: 'favorites', favs: list });
  if (screen === 'songs') updateSongs();
}
const songsFrom = (src) => mySongs().filter((s) => s.src === src);

function parseSongText(text) {
  return String(text || '').split(/\r?\n/).map((line) => {
    let [title, artist] = line.split('\t');
    if (artist === undefined && line.includes(' - ')) [title, artist] = line.split(' - ');
    return { title: (title || '').trim(), artist: (artist || '').trim(), src: 'apple' };
  }).filter((s) => s.title && s.artist);
}

function importApple(text) {
  const songs = parseSongText(text);
  if (!songs.length) { toast("Didn't find any songs. Run the shortcut first, then paste."); return false; }
  saveSongs([...mySongs().filter((s) => s.src !== 'apple'), ...songs]);
  awaitingPaste = false;
  toast(`Added ${songs.length} songs from Apple Music 🎉`);
  return true;
}

async function pasteSongs() {
  try {
    const text = await navigator.clipboard.readText();
    if (music.parsePlaylistLink(text)) return importLink(text);
    if (importApple(text)) return;
  } catch { /* clipboard blocked: show the manual box */ }
  $('#pasteBox').hidden = false;
  $('#pasteArea').focus();
}

// Playlist link import (Spotify, Apple Music or Amazon Music). No login: reads the playlist's public page.
let importing = false;
async function importLink(text) {
  if (importing) return;
  if (!music.parsePlaylistLink(text)) { toast('That isn’t a Spotify, Apple Music or Amazon Music playlist link.'); return; }
  importing = true;
  updateSongs();
  try {
    const { service, songs } = await music.importPlaylist(text);
    const src = { spotify: 'spotify', amazon: 'amazon' }[service] || 'applelist';
    saveSongs([...mySongs(), ...songs.map((s) => ({ ...s, src }))]);
    toast(`Added ${songs.length} songs from ${{ spotify: 'Spotify', amazon: 'Amazon Music' }[service] || 'Apple Music'} 🎉`);
    $('#linkBox').hidden = true;
  } catch (e) {
    toast(e.message, 5000);
  } finally {
    importing = false;
    updateSongs();
  }
}

// iPhones always confirm clipboard reads with their own small "Paste" bubble (a privacy rule no
// website can skip), so this is our button + Apple's bubble. Only fall back to a paste box when
// the clipboard can't be read at all, not when the bubble was dismissed.
// Spotify / Apple Music copy a *link* (not plain text), and iPhone Safari's readText() returns ""
// for that. clipboard.read() sees every format, including the link ("text/uri-list").
async function readClipboard() {
  if (navigator.clipboard?.read) {
    const parts = [];
    for (const item of await navigator.clipboard.read()) {
      for (const type of ['text/uri-list', 'text/plain', 'text/html']) {
        if (item.types.includes(type)) { try { parts.push(await (await item.getType(type)).text()); } catch { /* skip */ } }
      }
    }
    return parts.join('\n');
  }
  return navigator.clipboard.readText();
}

async function pasteLink() {
  const box = () => { $('#linkBox').hidden = false; $('#linkIn').focus(); };
  if (!navigator.clipboard?.read && !navigator.clipboard?.readText) return box();
  let text;
  try { text = await readClipboard(); }
  catch { toast('Tap the “Paste” bubble that pops up to allow it.'); return; }
  if (music.parsePlaylistLink(text)) return importLink(text.match(/https?:\/\/\S+/g)?.find((u) => music.parsePlaylistLink(u)) || text);
  if (!text.trim()) { box(); toast('Long-press the box and tap Paste.'); return; } // couldn't read this kind of copy: paste by hand
  toast('What you copied isn’t a playlist link. In the playlist, tap ⋯ → Share → Copy link.', 5000);
}

// ------------------------------------------------------------------ audio (all phones play in unison)

// Each 30-second clip is downloaded completely and decoded *before* it plays, then started at an
// exact moment on the audio clock. Nothing streams or seeks while playing, so it can't stutter,
// and every phone starts the clip at the same instant. The next song downloads during the current one.
const AC = window.AudioContext || window.webkitAudioContext;
let ctx = null, out = null, src = null, keepAlive = null;
let audioTimer = null, curRound = null, needTap = false;
const clips = new Map(); // url -> Promise<AudioBuffer>

function silentWav() {
  const n = 800, buf = new ArrayBuffer(44 + n), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 8000, true);
  v.setUint16(32, 1, true); v.setUint16(34, 8, true); w(36, 'data'); v.setUint32(40, n, true);
  for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
// iOS only allows sound after a tap, so the Host / Join / Start taps call this.
function unlockAudio() {
  // "playback" = music-app behavior: plays even with the iPhone's silent switch on (Safari 17+)
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* older iOS */ }
  if (!ctx && AC) { ctx = new AC(); out = ctx.createGain(); out.connect(ctx.destination); }
  if (ctx) {
    ctx.resume().catch(() => {});
    const b = ctx.createBufferSource(); b.buffer = ctx.createBuffer(1, 1, 22050); b.connect(ctx.destination); b.start();
  }
  // a silent looping <audio> keeps older iPhones' sound on when the silent switch is on
  if (!keepAlive) { keepAlive = new Audio(silentWav()); keepAlive.loop = true; keepAlive.setAttribute('playsinline', ''); }
  keepAlive.play().catch(() => {});
}

function clip(url) {
  if (!url || !ctx) return null;
  if (!clips.has(url)) {
    const p = fetch(url).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
      .then((b) => new Promise((res, rej) => ctx.decodeAudioData(b, res, rej)));
    p.catch(() => clips.delete(url)); // allow a retry
    clips.set(url, p);
    while (clips.size > 4) clips.delete(clips.keys().next().value); // decoded clips are big; keep a few
  }
  return clips.get(url);
}

function stopAudio(at) {
  if (!src || !ctx) return;
  const s = src, t = Math.max(ctx.currentTime, at || 0);
  if (!at) src = null;
  try {
    out.gain.cancelScheduledValues(ctx.currentTime);
    out.gain.setValueAtTime(1, Math.max(ctx.currentTime, t - 0.25));
    out.gain.linearRampToValueAtTime(0.0001, t); // short fade instead of a click
    s.stop(t + 0.02);
  } catch { /* already stopped */ }
}

async function startPlayback() {
  const r = curRound;
  if (!r || !ctx) return;
  if (ctx.state !== 'running') { await ctx.resume().catch(() => {}); }
  if (ctx.state !== 'running') { needTap = true; render(); return; }
  needTap = false;
  let buf;
  try { buf = await clip(r.preview); } catch { return; } // couldn't download: stay quiet rather than break the game
  if (curRound !== r || !buf) return;
  // server time → audio clock: when (in ctx time) did / will this song start?
  const startCtx = ctx.currentTime + (r.startAt - serverNow()) / 1000;
  const offset = Math.max(0, ctx.currentTime + 0.05 - startCtx); // joined late (slow download): skip ahead to stay in sync
  if (offset >= buf.duration - 0.5) return;
  stopAudio();
  const s = ctx.createBufferSource();
  s.buffer = buf;
  s.connect(out);
  out.gain.cancelScheduledValues(ctx.currentTime);
  out.gain.setValueAtTime(1, ctx.currentTime);
  s.start(Math.max(ctx.currentTime, startCtx), offset);
  src = s;
  if (S?.phase === 'reveal' && S.reveal) stopAudio(ctx.currentTime + (S.reveal.endAt - serverNow()) / 1000);
}

function syncAudio(prev, s) {
  const r = s.round;
  if (s.phase === 'round' && r?.preview && prev?.round?.startAt !== r.startAt) {
    clearTimeout(audioTimer);
    stopAudio();
    curRound = r;
    clip(r.preview); // usually already downloaded during the previous song
    // schedule a little early: the exact start time is set on the audio clock
    audioTimer = setTimeout(startPlayback, Math.max(0, r.startAt - serverNow() - 1500));
  } else if (s.phase === 'reveal' && s.reveal && prev?.phase !== 'reveal') {
    if (ctx) stopAudio(ctx.currentTime + Math.max(0, s.reveal.endAt - serverNow()) / 1000);
  } else if (s.phase !== 'round' && s.phase !== 'reveal') {
    clearTimeout(audioTimer);
    stopAudio();
    curRound = null;
  }
  if (s.phase === 'round' || s.phase === 'reveal') {
    clip(r?.next); // download the next song now
    preloadImage(r?.art); preloadImage(r?.nextArt); // so the cover shows instantly at the reveal
  }
}

const images = new Map();
function preloadImage(url) {
  if (!url || images.has(url)) return;
  const i = new Image(); i.src = url; images.set(url, i);
  if (images.size > 8) images.delete(images.keys().next().value);
}

// ------------------------------------------------------------------ sessions

function onState(state) {
  const prev = S;
  S = state;
  if (prev?.round?.startAt !== S.round?.startAt) pendingChoice = null;
  if (S.message && S.message !== prev?.message) toast(S.message, 4500);
  syncAudio(prev, S);
  render();
}

function myInfo() {
  const name = ($('#name')?.value ?? LS.get('mg_name', '')).trim();
  if (!name) { toast('Enter your name first'); $('#name')?.focus(); return null; }
  LS.set('mg_name', name);
  return { pid: PID, name, favs: mySongs }; // a function: reconnects always send the current list
}

function hostGame() {
  const info = myInfo();
  if (!info) return;
  unlockAudio();
  isHosting = true;
  session = hostSession({
    game: new Game(), me: info, onState,
    onReady: (code) => { roomCode = code; history.replaceState(null, '', '#' + code); render(); },
    onError: (e) => { toast("Couldn't create a game: " + (e.type || e.message), 5000); leave(); },
  });
  keepAwake();
  render();
}

function joinGame(code) {
  const info = myInfo();
  code = cleanCode(code);
  if (!info) return;
  if (code.length !== 4) { toast('Enter the 4-letter game code'); return; }
  unlockAudio();
  isHosting = false;
  roomCode = code;
  history.replaceState(null, '', '#' + code);
  session = joinSession({
    code, me: info, onState,
    onStatus: (st) => {
      clearTimeout(bannerTimer);
      if (st === 'connected') banner('');
      else if (st === 'reconnecting') bannerTimer = setTimeout(() => banner('Lost the host. Reconnecting…'), 2500); // ignore short blips
      else if (st === 'notfound') { toast(`No game found with code ${code}. Check the code, and make sure the host's screen is on.`, 5000); leave(); }
      else if (st === 'incompatible') { toast('This browser can’t connect. Use Safari or Chrome.'); leave(); }
    },
  });
  keepAwake();
  render();
}

function leave() {
  session?.close();
  session = null; S = null; isHosting = false; roomCode = null;
  stopAudio(); clearTimeout(audioTimer); curRound = null;
  wakeLock?.release?.(); wakeLock = null;
  clearTimeout(bannerTimer); banner('');
  history.replaceState(null, '', appUrl());
  render();
}

// ------------------------------------------------------------------ rendering

function render() {
  if (overlay === 'songs') return mount('songs', buildSongs, updateSongs);
  if (!session) return mount('home', buildHome);
  if (!S || (isHosting && !roomCode)) return mount('connecting', buildConnecting);
  if (S.phase === 'lobby') return mount('lobby', buildLobby, updateLobby);
  if (S.phase === 'loading') return mount('loading', renderLoading, renderLoading);
  if (S.phase === 'round') return mount('round', renderRound, renderRound);
  if (S.phase === 'reveal') return mount('reveal', renderReveal, renderReveal);
  if (S.phase === 'final') return mount('final', renderFinal, renderFinal);
}
// build a screen once, then only update its dynamic parts (keeps text boxes focused)
function mount(name, build, update) {
  if (screen !== name) { screen = name; window.scrollTo(0, 0); build(); if (update && update !== build) update(); }
  else if (update) update();
}

function buildHome() {
  const code = cleanCode(location.hash.slice(1));
  const n = mySongs().length;
  app.innerHTML = `
    <div class="logo">🎧</div>
    <h1 class="center">Music Guesser</h1>
    <p class="center dim">Hear a song. Pick it fast. Beat your friends.</p>
    <div class="card">
      <h2>Your name</h2>
      <input id="name" type="text" maxlength="20" autocomplete="off" placeholder="e.g. Alex" value="${esc(LS.get('mg_name', ''))}">
    </div>
    <button id="songsBtn" class="card songs-btn">
      <span><b>My songs</b><br><span class="dim small">${n ? `${n} added` : 'Add from Apple Music or search'}</span></span><span class="chev">›</span>
    </button>
    ${code.length === 4 ? `
      <button id="joinLink" class="btn-primary">Join game ${esc(code)}</button>
      <button id="hostBtn" class="btn-ghost">Host a new game instead</button>` : `
      <button id="hostBtn" class="btn-primary">Host a game</button>
      <div class="card">
        <h2>Join a game</h2>
        <div class="row"><input id="code" type="text" maxlength="4" placeholder="CODE" autocapitalize="characters" autocomplete="off" class="code-in"><button id="joinBtn">Join</button></div>
      </div>`}
    <p class="center dim small">Turn your volume up 🔊</p>`;
  $('#songsBtn').onclick = () => { overlay = 'songs'; render(); };
  $('#hostBtn').onclick = hostGame;
  if ($('#joinLink')) $('#joinLink').onclick = () => joinGame(code);
  if ($('#joinBtn')) {
    $('#joinBtn').onclick = () => joinGame($('#code').value);
    $('#code').onkeydown = (e) => { if (e.key === 'Enter') joinGame($('#code').value); };
    $('#code').oninput = (e) => { e.target.value = cleanCode(e.target.value); };
  }
}

function buildConnecting() {
  app.innerHTML = `<div class="spinner"></div>
    <p class="center dim">${isHosting ? 'Creating your game…' : `Connecting to game ${esc(roomCode)}…`}</p>
    <button id="cancel" class="btn-ghost" style="margin-top:20px">Cancel</button>`;
  $('#cancel').onclick = leave;
}

// ---- song picker

function buildSongs() {
  const inGame = !!session;
  const getSc = SHORTCUT_ICLOUD
    ? `<a class="btn-link" href="${SHORTCUT_ICLOUD}">Get the shortcut</a> <span class="dim small">one time. Tap “Add Shortcut”.</span>`
    : `<a class="btn-link" href="${SHORTCUT_URL}" download="Music Guesser.shortcut">Get the shortcut</a>
       <span class="dim small">one time. Tap <b>Download</b>, then the ⬇︎ in Safari’s address bar, then the file → “Add Shortcut”.</span>`;
  app.innerHTML = `
    <div class="top"><h1>My songs</h1><button id="done">Done</button></div>
    <p class="dim small">In <b>Blend</b> mode, answers come from these.${inGame ? ' <b>Hosts:</b> add songs before starting. Leaving the app pauses the game.' : ''}</p>
    <div class="card">
      <h2>Spotify <span class="free">free</span></h2>
      <p id="spStatus" class="small"></p>
      <ol class="steps">
        <li>In Spotify, open a playlist of songs you love. <span class="dim small">Try <b>On Repeat</b>, <b>Your Top Songs 2025</b>, or your own.</span></li>
        <li>Tap <b>⋯</b> → <b>Share</b> → <b>Copy link</b>.</li>
        <li><button class="btn-spotify paste-link">Paste playlist link</button><span class="dim small"> then tap <b>Paste</b> in the bubble</span></li>
      </ol>
      <p class="dim small" style="margin-top:10px">Spotify shares the first 100 songs of each playlist. Paste more playlists to add more.</p>
    </div>
    <div id="linkBox" class="card" hidden>
      <p class="dim small">Long-press the box and tap <b>Paste</b>:</p>
      <div class="row" style="margin-top:8px"><input id="linkIn" type="text" placeholder="Playlist link" autocomplete="off"><button id="linkGo">Add</button></div>
    </div>
    <div class="card">
      <h2>Apple Music <span class="free">free</span></h2>
      <p id="appleStatus" class="small"></p>
      <p class="small" style="margin-top:10px"><b>Quickest:</b> on a playlist (like <b>Replay 2025</b>), tap <b>⋯</b> → <b>Share</b> → <b>Copy link</b>.</p>
      <button class="btn-apple paste-link" style="margin-top:10px">Paste playlist link</button>
      <p class="dim small" style="margin-top:6px">Then tap <b>Paste</b> in the bubble that pops up (an iPhone privacy step).</p>
      <details class="more">
        <summary>Or use your most-played songs</summary>
        <ol class="steps">
          <li>${getSc}</li>
          <li><a class="btn-link" id="runSc" href="shortcuts://run-shortcut?name=${encodeURIComponent(SHORTCUT_NAME)}">Run it</a> <span class="dim small">copies your most-played songs</span></li>
          <li><button id="paste" class="btn-apple">Paste my songs</button></li>
        </ol>
        <div id="pasteBox" hidden>
          <p class="dim small">Long-press below and tap <b>Paste</b>:</p>
          <textarea id="pasteArea" rows="3" placeholder="Paste here"></textarea>
        </div>
      </details>
    </div>
    <div class="card">
      <h2>Amazon Music <span class="free">free</span></h2>
      <p id="amStatus" class="small"></p>
      <p class="small" style="margin-top:6px">On a playlist, tap <b>⋯</b> → <b>Share</b> → <b>Copy link</b>.</p>
      <button class="btn-amazon paste-link" style="margin-top:10px">Paste playlist link</button>
      <p class="dim small" style="margin-top:6px">Then tap <b>Paste</b> in the bubble that pops up.</p>
    </div>
    <div class="card">
      <h2>Search songs or artists</h2>
      <input id="q" type="search" placeholder="e.g. Taylor Swift, Mr. Brightside" autocomplete="off">
      <div id="results" class="results"></div>
      <div id="added" class="chips"></div>
    </div>`;
  $('#done').onclick = () => { overlay = null; render(); };
  $('#runSc').onclick = () => { awaitingPaste = true; };
  $('#paste').onclick = pasteSongs;
  $('#pasteArea').oninput = (e) => { if (importApple(e.target.value)) { e.target.value = ''; $('#pasteBox').hidden = true; } };
  app.querySelectorAll('.paste-link').forEach((b) => b.onclick = pasteLink);
  $('#linkGo').onclick = () => importLink($('#linkIn').value);
  $('#linkIn').onkeydown = (e) => { if (e.key === 'Enter') importLink($('#linkIn').value); };
  $('#linkIn').onpaste = () => setTimeout(() => importLink($('#linkIn').value), 0);
  let timer, seq = 0;
  $('#q').oninput = (e) => {
    clearTimeout(timer);
    const term = e.target.value.trim();
    if (term.length < 2) { $('#results').innerHTML = ''; return; }
    timer = setTimeout(async () => {
      const my = ++seq;
      try {
        const r = await music.search(term);
        if (my === seq) showResults(r);
      } catch { if (my === seq) $('#results').innerHTML = '<p class="dim small">Search failed. Check your connection.</p>'; }
    }, 450);
  };
}

function showResults({ artists, songs }) {
  const items = [
    ...artists.map((a) => ({ artist: a.artist, title: '', label: a.artist, sub: `Artist${a.genre ? ' · ' + a.genre : ''}`, art: '' })),
    ...songs.map((s) => ({ artist: s.artist, title: s.title, label: s.title, sub: s.artist, art: s.art })),
  ];
  $('#results').innerHTML = items.map((it, i) => `
    <button class="result-row" data-i="${i}">
      <span class="thumb" style="${it.art ? `background-image:url('${esc(it.art)}')` : ''}">${it.art ? '' : '👤'}</span>
      <span class="grow"><b>${esc(it.label)}</b><br><span class="dim small">${esc(it.sub)}</span></span><span class="plus">＋</span>
    </button>`).join('') || '<p class="dim small">No matches.</p>';
  $('#results').querySelectorAll('.result-row').forEach((b) => b.onclick = () => {
    const it = items[+b.dataset.i];
    saveSongs([...mySongs(), { title: it.title, artist: it.artist, src: 'search' }]);
    b.classList.add('added'); b.querySelector('.plus').textContent = '✓';
  });
}

function updateSongs() {
  const isApple = (s) => s.src === 'apple' || s.src === 'applelist';
  const apple = mySongs().filter(isApple).length, sp = songsFrom('spotify').length;
  const loading = importing ? '<span class="dim">Loading playlist… (can take ~10 s)</span>' : '';
  $('#appleStatus').innerHTML = loading || (apple
    ? `✓ ${apple} songs added <button class="link" id="rmApple">remove</button>`
    : awaitingPaste ? '<b>Back from Shortcuts?</b> Open “Or use your most-played songs” and tap “Paste my songs”.' : '');
  if ($('#rmApple')) $('#rmApple').onclick = () => saveSongs(mySongs().filter((s) => !isApple(s)));
  $('#paste').classList.toggle('pulse', awaitingPaste);
  if (awaitingPaste) $('details.more').open = true;
  $('#spStatus').innerHTML = loading || (sp ? `✓ ${sp} songs added <button class="link" id="rmSp">remove</button>` : '');
  if ($('#rmSp')) $('#rmSp').onclick = () => saveSongs(mySongs().filter((s) => s.src !== 'spotify'));
  const am = songsFrom('amazon').length;
  $('#amStatus').innerHTML = loading || (am ? `✓ ${am} songs added <button class="link" id="rmAm">remove</button>` : '');
  if ($('#rmAm')) $('#rmAm').onclick = () => saveSongs(mySongs().filter((s) => s.src !== 'amazon'));
  app.querySelectorAll('.paste-link').forEach((b) => { b.disabled = importing; });
  const picked = mySongs().map((s, i) => ({ ...s, i })).filter((s) => s.src === 'search');
  $('#added').innerHTML = picked.map((s) => `<span class="chip">${esc(s.title ? `${s.title} · ${s.artist}` : s.artist)}<button data-i="${s.i}">×</button></span>`).join('');
  $('#added').querySelectorAll('button').forEach((b) => b.onclick = () => { const l = mySongs(); l.splice(+b.dataset.i, 1); saveSongs(l); });
}

// ---- lobby

function buildLobby() {
  const link = appUrl() + '#' + roomCode;
  app.innerHTML = `
    <div class="top"><span class="dim">Game code</span><button id="leave" class="btn-small">Leave</button></div>
    <div class="code">${esc(roomCode)}</div>
    <div class="card invite">
      <div id="qr" class="qr"></div>
      <p class="small dim">Friends scan this with their camera, or open<br><b class="url">${esc(appUrl().replace(/^https?:\/\//, ''))}</b><br>and enter the code.</p>
    </div>
    <div class="card"><h2>Players</h2><div id="players" class="players"></div></div>
    <button id="songsBtn" class="card songs-btn"><span><b>My songs</b><br><span class="dim small" id="songCount"></span></span><span class="chev">›</span></button>
    <div class="card" id="settings"></div>
    <div id="startArea"></div>`;
  $('#leave').onclick = () => { if (!isHost() || confirm('You are the host. Leaving ends the game for everyone.')) leave(); };
  $('#songsBtn').onclick = () => { overlay = 'songs'; render(); };
  loadScript('https://unpkg.com/qrcode-generator@1.4.4/qrcode.js').then(() => {
    const qr = window.qrcode(0, 'M');
    qr.addData(link);
    qr.make();
    if ($('#qr')) $('#qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  }).catch(() => { $('#qr').remove(); });
}

function updateLobby() {
  $('#players').innerHTML = S.players.map((p) => `
    <div class="player ${p.connected ? '' : 'off'}">
      ${avatar(p.name)}<span class="name">${esc(p.name)}${p.id === S.you ? ' <span class="dim">(you)</span>' : ''}</span>
      ${p.favCount ? `<span class="tag">♫ ${p.favCount}</span>` : ''}
      ${p.id === S.hostId ? '<span class="tag host">host</span>' : ''}
    </div>`).join('');
  const n = mySongs().length;
  $('#songCount').textContent = n ? `${n} songs for Blend mode` : 'Add songs for Blend mode';

  const st = S.settings, host = isHost(), el = $('#settings');
  if (host) {
    el.innerHTML = `
      <h2>Game mode</h2>
      <div class="seg">${Object.entries(MODES).map(([k, [label]]) => `<button data-mode="${k}" class="${st.mode === k ? 'on' : ''}">${label}</button>`).join('')}</div>
      <p class="dim small" style="margin-top:8px">${MODES[st.mode][1]}</p>
      <h2 style="margin-top:18px">Time to guess: <span id="gtLabel" class="val">${st.guessTime}s</span></h2>
      <input id="gt" type="range" min="5" max="30" step="1" value="${st.guessTime}">
      <h2 style="margin-top:14px">Songs</h2>
      <div class="seg" style="grid-template-columns:repeat(4,1fr)">${[5, 10, 15, 20].map((k) => `<button data-rounds="${k}" class="${st.rounds === k ? 'on' : ''}">${k}</button>`).join('')}</div>`;
    el.querySelectorAll('[data-mode]').forEach((b) => b.onclick = () => act({ type: 'settings', settings: { mode: b.dataset.mode } }));
    el.querySelectorAll('[data-rounds]').forEach((b) => b.onclick = () => act({ type: 'settings', settings: { rounds: +b.dataset.rounds } }));
    $('#gt').oninput = (e) => { $('#gtLabel').textContent = e.target.value + 's'; };
    $('#gt').onchange = (e) => act({ type: 'settings', settings: { guessTime: +e.target.value } });
  } else {
    el.innerHTML = `<h2>Game settings</h2><p><b>${MODES[st.mode][0]}</b> · ${st.rounds} songs · ${st.guessTime}s to guess</p>
      <p class="dim small" style="margin-top:4px">${MODES[st.mode][1]}</p>`;
  }
  const hostName = S.players.find((p) => p.id === S.hostId)?.name || 'the host';
  $('#startArea').innerHTML = readiness() + (host
    ? `<button id="startBtn" class="btn-primary">Start game ▶</button>
       <p class="center dim small" style="margin-top:10px">You're hosting. Keep this screen open until the game ends.</p>`
    : `<p class="center dim">Waiting for ${esc(hostName)} to start…</p><p id="link" class="center dim small" style="margin-top:6px"></p>`);
  if (host) $('#startBtn').onclick = () => { unlockAudio(); act({ type: 'start' }); };
  showLinkInfo();
}

// Blend only: are everyone's songs looked up yet? (Apple limits lookups, so the lobby does it ahead of time.)
function readiness() {
  if (S.settings.mode !== 'blend') return '';
  const fans = S.players.filter((p) => p.prep);
  if (!fans.length) return '';
  const T = 3, got = fans.reduce((a, p) => a + (p.prep.done ? T : Math.min(p.prep.ready, T)), 0), pct = Math.round((100 * got) / (T * fans.length));
  const waiting = fans.filter((p) => !p.prep.done).map((p) => `${p.name} ${p.prep.ready}/${T}`);
  const L = S.lookups, stat = L ? `<p class="tiny">${L.artists} artist${L.artists === 1 ? '' : 's'} looked up${L.failed ? ` · ${L.failed} failed` : ''}${L.refused ? ` · Apple busy ×${L.refused}` : ''}${L.relay ? ` · ${L.relay} via backup` : ''}${L.failed && L.error ? `<br>${esc(L.error)}` : ''}</p>` : '';
  return `<div class="ready ${waiting.length ? '' : 'ok'}">
    <div class="ready-bar"><div style="width:${pct}%"></div></div>
    <p class="small">${waiting.length
      ? `Getting Blend songs ready… <span class="dim">(${esc(waiting.join(', '))})</span>`
      : '✓ Blend songs ready. Start anytime!'}</p>${stat}</div>`;
}

// Guests: how good is the connection to the host? (helps explain late audio)
function showLinkInfo() {
  const el = $('#link'), i = session?.info?.();
  if (!el || !i) return;
  const how = { wifi: 'same Wi-Fi', direct: 'direct', relay: 'through a relay (slower)' }[i.route] || 'checking…';
  el.textContent = i.rtt == null ? 'Connecting…' : `Connection to host: ${how}, ${i.rtt} ms${i.rtt > 250 ? ' (slow)' : ''}`;
}
setInterval(showLinkInfo, 2000);
window.mgInfo = () => session?.info?.(); // for debugging from the console

// ---- game screens

function renderLoading() {
  app.innerHTML = `<div class="spinner"></div><p class="center dim">Picking songs…</p>
    ${S.round?.busy ? '<p class="center dim small" style="margin-top:8px">Apple limits how fast songs can be looked up. Hang on a few seconds.</p>' : ''}
    ${isHost() ? '<button id="cancel" class="btn-ghost" style="margin-top:20px">Cancel</button>' : ''}`;
  if (isHost()) $('#cancel').onclick = () => act({ type: 'lobby' });
}

function scoreboard(withDelta) {
  const ps = [...S.players].sort((a, b) => b.score - a.score);
  return `<div class="players board">${ps.map((p) => `
    <div class="player ${p.connected ? '' : 'off'}">${avatar(p.name)}<span class="name">${esc(p.name)}</span>
      ${withDelta && p.last ? (p.last.correct ? `<span class="delta">+${p.last.points}</span>` : '<span class="delta bad">✗</span>') : ''}
      <span class="pts">${p.score}</span></div>`).join('')}</div>`;
}

function renderRound() {
  const r = S.round, now = serverNow();
  if (now < r.startAt) {
    app.innerHTML = `
      <div class="top"><span>Song ${r.n} / ${r.total}</span><span class="dim">${MODES[S.settings.mode][0]}</span></div>
      <div class="big">${Math.ceil((r.startAt - now) / 1000)}</div>
      <p class="center dim">Get ready…</p>
      ${r.n > 1 ? `<div class="card"><h2>Scores</h2>${scoreboard(false)}</div>` : ''}`;
    return;
  }
  const mine = r.myChoice ?? pendingChoice;
  const live = S.players.filter((p) => p.connected);
  const answered = live.filter((p) => p.answered).length;
  app.innerHTML = `
    <div class="top"><span>Song ${r.n} / ${r.total}</span><span class="secs" id="secs"></span></div>
    <div class="timer"><div id="bar"></div></div>
    <div class="disc spin"></div>
    <p class="status">${needTap ? '<button id="tapSound">🔊 Tap for sound</button>'
      : mine != null ? `Locked in! Waiting for others (${answered}/${live.length})` : 'What song is this?'}</p>
    <div class="options">${r.options.map((o, i) => `
      <button class="opt c${i} ${mine != null ? (mine === i ? 'mine' : 'faded') : ''}" data-i="${i}" ${mine != null ? 'disabled' : ''}>
        <span class="t">${esc(o.title)}</span><span class="a">${esc(o.artist)}</span></button>`).join('')}</div>`;
  app.querySelectorAll('.opt').forEach((b) => b.onclick = () => {
    if (pendingChoice != null || S.round.myChoice != null) return;
    pendingChoice = +b.dataset.i;
    act({ type: 'answer', choice: pendingChoice }).then((res) => { if (!res.ok) { pendingChoice = null; render(); } });
    render();
  });
  if (needTap) $('#tapSound').onclick = () => { unlockAudio(); startPlayback(); render(); };
  tick();
}

function renderReveal() {
  const r = S.round, rv = S.reveal, my = me()?.last;
  const res = !my || my.choice == null ? ['bad', '⏱ Too slow'] : my.correct ? ['good', `+${my.points}`] : ['bad', '✗ Nope'];
  const f = rv.from;
  const from = !f ? '' : f.chart ? 'From the charts' : f.exact ? `From ${f.name}’s songs` : `By an artist from ${f.name}’s songs`;
  app.innerHTML = `
    <div class="top"><span>Song ${r.n} / ${r.total}</span><span class="dim">${MODES[S.settings.mode][0]}</span></div>
    <div class="art" style="background-image:url('${esc(rv.art)}')"></div>
    <div class="center"><p class="song-title">${esc(rv.title)}</p><p class="dim">${esc(rv.artist)} · ${esc(rv.album)}</p>
      ${from ? `<p class="from">${esc(from)}</p>` : ''}</div>
    <p class="result ${res[0]}">${res[1]}</p>
    <div class="options">${r.options.map((o, i) => `
      <button class="opt c${i} ${i === rv.correct ? 'right' : i === r.myChoice ? 'wrong' : 'faded'}" disabled>
        <span class="t">${esc(o.title)}</span><span class="a">${esc(o.artist)}</span></button>`).join('')}</div>
    <div class="card">${scoreboard(true)}</div>`;
}

function renderFinal() {
  const ps = [...S.players].sort((a, b) => b.score - a.score);
  const medals = ['🥇', '🥈', '🥉'];
  app.innerHTML = `
    <div class="logo" style="margin-top:4vh">🏆</div>
    <h1 class="center">${esc(ps[0]?.name || '')} wins!</h1>
    <div class="card players board">${ps.map((p, i) => `
      <div class="player"><span class="medal">${medals[i] || i + 1}</span>${avatar(p.name)}
        <span class="name">${esc(p.name)}</span><span class="pts">${p.score}</span></div>`).join('')}</div>
    ${isHost() ? '<button id="again" class="btn-primary">Play again</button>' : '<p class="center dim">Waiting for the host…</p>'}
    <button id="leave" class="btn-ghost">Leave game</button>`;
  if (isHost()) $('#again').onclick = () => act({ type: 'lobby' });
  $('#leave').onclick = () => { if (!isHost() || confirm('Leaving ends the game for everyone.')) leave(); };
}

// per frame: timer bar, seconds left, countdown → song
let lastKey = '';
function tick() {
  if (S?.phase === 'round' && S.round && !overlay) {
    const r = S.round, now = serverNow();
    const key = r.startAt + (now < r.startAt ? 'cd' + Math.ceil((r.startAt - now) / 1000) : 'play');
    if (key !== lastKey) { lastKey = key; if (screen === 'round') renderRound(); return; }
    const bar = $('#bar');
    if (bar) {
      const left = Math.max(0, r.deadline - now);
      bar.style.width = (100 * left) / (r.guessTime * 1000) + '%';
      $('#secs').textContent = Math.ceil(left / 1000) + 's';
    }
  } else lastKey = '';
}
(function loop() { tick(); requestAnimationFrame(loop); })();

// ------------------------------------------------------------------ boot

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  session?.wake();
  keepAwake();
  if (ctx && ctx.state !== 'running') ctx.resume().then(() => curRound && startPlayback()).catch(() => {});
  if (screen === 'songs') updateSongs();
});
window.addEventListener('hashchange', () => { if (!session && screen === 'home') { screen = null; render(); } });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});

if (!window.Peer) toast("Couldn't load the connection library. Check your internet connection.", 6000);
render();
