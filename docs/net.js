// Phone-to-phone connections (WebRTC via PeerJS). The free PeerJS cloud service only
// introduces the phones to each other; after that they talk directly.
/* global Peer */

const PREFIX = 'music-guesser-v1-';
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I / O (look like 1 / 0)
export const newCode = () => Array.from({ length: 4 }, () => LETTERS[Math.floor(Math.random() * LETTERS.length)]).join('');
export const cleanCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);

// ------------------------------------------------------------------ host: owns the Game

export function hostSession({ game, me, onReady, onState, onError }) {
  let peer, code, closed = false;
  const conns = new Map(); // pid -> { conn, seen }

  function open() {
    code = newCode();
    peer = new Peer(PREFIX + code);
    peer.on('open', () => onReady(code));
    peer.on('connection', accept);
    peer.on('disconnected', () => { if (!closed) setTimeout(() => !peer.destroyed && peer.reconnect(), 1000); });
    peer.on('error', (e) => {
      if (e.type === 'unavailable-id') { peer.destroy(); open(); } // code taken, pick another
      else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(e.type)) console.warn('peer', e.type);
      else if (e.type !== 'peer-unavailable') onError(e);
    });
  }

  function accept(conn) {
    let pid = null;
    conn.on('data', (d) => {
      if (pid) conns.get(pid) && (conns.get(pid).seen = Date.now());
      if (d.t === 'ping') return conn.send({ t: 'pong', c: d.c, s: Date.now() });
      if (d.t === 'hello') {
        pid = String(d.pid).slice(0, 40);
        const old = conns.get(pid);
        if (old && old.conn !== conn) old.conn.close();
        conns.set(pid, { conn, seen: Date.now() });
        game.addPlayer(pid, d.name, d.favs, (state) => conn.open && conn.send({ t: 'state', state }));
        return;
      }
      if (d.t === 'action' && pid) conn.send({ t: 'reply', id: d.id, r: game.action(pid, d.msg) });
    });
    conn.on('close', () => {
      if (pid && conns.get(pid)?.conn === conn) { conns.delete(pid); game.setConnected(pid, false); }
    });
  }

  // phones ping every 2 s; a phone that goes quiet (locked, left the app) is marked away
  const beat = setInterval(() => {
    for (const [pid, c] of conns) {
      if (Date.now() - c.seen > 9000) { conns.delete(pid); c.conn.close(); game.setConnected(pid, false); }
    }
  }, 2000);

  open();
  game.addPlayer(me.pid, me.name, me.favs, onState); // the host plays too

  return {
    get code() { return code; },
    action: async (msg) => game.action(me.pid, msg),
    serverNow: () => Date.now(),
    wake() { if (peer?.disconnected && !peer.destroyed) peer.reconnect(); },
    close() { closed = true; clearInterval(beat); for (const c of conns.values()) c.conn.close(); peer?.destroy(); },
  };
}

// ------------------------------------------------------------------ guest

export function joinSession({ code, me, onState, onStatus }) {
  let conn = null, closed = false, offset = 0, samples = [], reqId = 0, everOpened = false, misses = 0, failAttempt = () => {};
  const pending = new Map();
  const peer = new Peer();

  function connect() {
    if (closed) return;
    onStatus(everOpened ? 'reconnecting' : 'connecting');
    const c = peer.connect(PREFIX + code, { reliable: true, serialization: 'json' });
    conn = c;
    let failed = false;
    const fail = () => { if (failed) return; failed = true; clearTimeout(timeout); if (conn === c) retry(); };
    failAttempt = fail;
    const timeout = setTimeout(() => { if (!c.open) { c.close(); fail(); } }, 8000);
    c.on('open', () => {
      clearTimeout(timeout);
      everOpened = true; misses = 0;
      c.send({ t: 'hello', pid: me.pid, name: me.name, favs: me.favs });
      onStatus('connected');
      for (let i = 0; i < 6; i++) setTimeout(ping, i * 150); // quick clock sync
    });
    c.on('data', (d) => {
      if (d.t === 'state') onState(d.state);
      else if (d.t === 'pong') {
        const rtt = Date.now() - d.c;
        samples = [...samples, { rtt, off: d.s - (d.c + rtt / 2) }].slice(-12);
        offset = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).off; // lowest-latency sample is most accurate
      } else if (d.t === 'reply') { pending.get(d.id)?.(d.r); pending.delete(d.id); }
    });
    c.on('close', fail);
  }

  function retry() {
    if (closed) return;
    if (!everOpened && ++misses >= 3) { onStatus('notfound'); return; }
    onStatus(everOpened ? 'reconnecting' : 'connecting');
    setTimeout(connect, 1500);
  }

  function ping() { if (conn?.open) conn.send({ t: 'ping', c: Date.now() }); }
  const pinger = setInterval(ping, 2000);

  peer.on('open', connect);
  peer.on('error', (e) => {
    if (e.type === 'peer-unavailable') failAttempt();
    else if (e.type === 'browser-incompatible') onStatus('incompatible');
    else console.warn('peer', e.type);
  });
  peer.on('disconnected', () => { if (!closed) setTimeout(() => !peer.destroyed && peer.reconnect(), 1000); });

  return {
    code,
    serverNow: () => Date.now() + offset,
    action(msg) {
      if (!conn?.open) return Promise.resolve({ ok: false, error: 'Not connected' });
      const id = ++reqId;
      conn.send({ t: 'action', id, msg });
      return new Promise((res) => { pending.set(id, res); setTimeout(() => { if (pending.delete(id)) res({ ok: false }); }, 6000); });
    },
    wake() {
      if (peer.disconnected && !peer.destroyed) peer.reconnect();
      if (!conn?.open) connect();
      samples = []; for (let i = 0; i < 6; i++) setTimeout(ping, i * 150);
    },
    close() { closed = true; clearInterval(pinger); conn?.close(); peer.destroy(); },
  };
}
