'use strict';
// Tollywood Talkies — multiplayer movie-name guessing game.
// No dependencies: plain Node http, Server-Sent Events for live updates, POST /api for actions.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const MOVIES = require('./movies');
const photos = require('./photos');

const PORT = Number(process.env.PORT) || 3000;
const MAX_PLAYERS = 8;
const REVEAL_MS = 8000;
const SCORING = { max: 1000, min: 300, hintCost: 0.2 };
const MODES = ['emoji', 'plot', 'jumble', 'vowels'];
const ROUND_OPTIONS = [5, 8, 10, 15];
const SECOND_OPTIONS = [20, 30, 45, 60];

const rooms = new Map();

// ---------- answer matching ----------
const strict = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
// Forgive common Telugu-to-English spelling variation: oo/u, ee/i, th/t, dh/d, doubled letters.
const loose = s => strict(s).replace(/oo/g, 'u').replace(/ee/g, 'i').replace(/([bcdgjkpst])h/g, '$1').replace(/(.)\1+/g, '$1');

function lev(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

function check(guess, movie) {
  const g = strict(guess);
  if (!g) return 'no';
  let close = false;
  for (const answer of [movie.title, ...(movie.alt || [])]) {
    const s = strict(answer);
    if (g === s) return 'yes';
    if (s.length < 4) continue;
    const d = lev(loose(g), loose(s));
    if (d === 0) return 'yes';
    if (s.length < 5) continue;
    const tol = s.length >= 10 ? 2 : 1;
    if (d <= tol) return 'yes';
    if (d <= tol + 2) close = true;
  }
  return close ? 'close' : 'no';
}

// ---------- clues ----------
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function modesFor(m) {
  const letters = strict(m.title).replace(/[0-9]/g, '');
  const out = ['emoji', 'plot'];
  if (letters.length >= 5) {
    out.push('jumble');
    if ((m.title.match(/[aeiou]/gi) || []).length >= 2) out.push('vowels');
  }
  return out;
}

function jumbleWord(w) {
  if (!/^[A-Z]{2,}$/.test(w)) return w;
  for (let i = 0; i < 12; i++) {
    const s = shuffle(w.split('')).join('');
    if (s !== w) return s;
  }
  return w;
}

function makeClue(m, mode) {
  const T = m.title.toUpperCase();
  if (mode === 'emoji') return m.emoji;
  if (mode === 'plot') return m.plot;
  if (mode === 'jumble') return T.split(' ').map(jumbleWord).join(' ');
  return T.replace(/[AEIOU]/g, '_');
}

function makeHints(m, mode) {
  const words = m.title.split(' ').length;
  const shape = mode === 'emoji' || mode === 'plot'
    ? ` · Starts with “${m.title[0].toUpperCase()}”, ${words} word${words > 1 ? 's' : ''}`
    : '';
  const made = `Released in ${m.year} · Directed by ${m.director}`;
  const cast = `Starring ${m.hero}${shape}`;
  const pics = photos.forMovie(m).map((file, i) => ({
    file,
    // First photo is a zoomed-in strip from a random spot; the second is a full frame.
    crop: i === 0 ? { x: crypto.randomInt(20, 81), y: crypto.randomInt(20, 71) } : null,
  }));
  if (pics.length === 2) return [...pics, { text: `${made} · ${cast}` }];
  return [...pics, { text: made }, { text: cast }];
}

// What a player may see of a hint: never the photo's source address, which would give the movie away.
function hintView(room, h, i) {
  return h.file ? { photo: `r=${room.round}&n=${i}`, crop: h.crop } : { text: h.text };
}

// Telugu films are often listed with a subtitle, e.g. "Baahubali: The Beginning".
function sameTitle(listed, movie) {
  return check(listed, movie) === 'yes' || check(String(listed).split(/[:\-–(]/)[0], movie) === 'yes';
}

// ---------- rooms ----------
function newCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do {
    code = Array.from({ length: 4 }, () => chars[crypto.randomInt(chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function cleanName(room, raw) {
  let name = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 16) || 'Player';
  const taken = new Set([...room.players.values()].map(p => p.name.toLowerCase()));
  let out = name, n = 2;
  while (taken.has(out.toLowerCase())) out = `${name.slice(0, 14)} ${n++}`;
  return out;
}

function addPlayer(room, name) {
  const p = {
    id: crypto.randomBytes(16).toString('hex'), // secret, only this player knows it
    pub: crypto.randomBytes(4).toString('hex'), // shown to everyone
    name: cleanName(room, name),
    score: 0, solved: false, points: 0, hints: 0, lastGuess: 0, conns: new Set(), goneTimer: null,
  };
  room.players.set(p.id, p);
  if (!room.hostId) room.hostId = p.id;
  return p;
}

function view(room, me) {
  const q = room.q;
  const showQ = q && (room.phase === 'question' || room.phase === 'reveal');
  return {
    code: room.code, phase: room.phase, settings: room.settings, round: room.round, total: room.total,
    you: me.pub, host: room.players.get(room.hostId)?.pub || null,
    max: MAX_PLAYERS, scoring: SCORING, now: Date.now(), nextAt: room.nextAt,
    players: [...room.players.values()].map(p => ({
      pub: p.pub, name: p.name, score: p.score, online: p.conns.size > 0, solved: p.solved, points: p.points,
    })),
    q: showQ ? { mode: q.mode, clue: q.clue, endsAt: q.endsAt, duration: q.duration, hintCount: q.hints.length } : null,
    hints: showQ ? q.hints.slice(0, me.hints).map((h, i) => hintView(room, h, i)) : [],
    answer: room.phase === 'reveal' && q
      ? { title: q.movie.title, year: q.movie.year, hero: q.movie.hero, director: q.movie.director }
      : null,
  };
}

function push(room, p) {
  const data = `data: ${JSON.stringify(view(room, p))}\n\n`;
  for (const res of p.conns) res.write(data);
}

function broadcast(room) {
  room.lastActive = Date.now();
  for (const p of room.players.values()) push(room, p);
}

function scoreFor(room, p, now) {
  const q = room.q;
  const frac = Math.max(0, Math.min(1, (q.endsAt - now) / q.duration));
  return Math.round((SCORING.min + (SCORING.max - SCORING.min) * frac) * (1 - SCORING.hintCost * p.hints));
}

function startGame(room) {
  const mode = room.settings.mode;
  let pool = MOVIES.map((_, i) => i).filter(i => mode === 'mixed' || modesFor(MOVIES[i]).includes(mode));
  let fresh = pool.filter(i => !room.used.has(i));
  if (fresh.length < room.settings.rounds) { room.used.clear(); fresh = pool; }
  room.queue = shuffle(fresh).slice(0, room.settings.rounds);
  room.total = room.queue.length;
  room.round = 0;
  for (const p of room.players.values()) p.score = 0;
  nextRound(room);
}

function nextRound(room) {
  clearTimeout(room.timer);
  if (!room.queue.length) {
    room.phase = 'final';
    room.q = null;
    room.nextAt = null;
    return broadcast(room);
  }
  const idx = room.queue.shift();
  room.used.add(idx);
  const movie = MOVIES[idx];
  const options = modesFor(movie);
  const mode = room.settings.mode === 'mixed' ? options[crypto.randomInt(options.length)] : room.settings.mode;
  const duration = room.settings.seconds * 1000;
  room.round++;
  room.phase = 'question';
  room.nextAt = null;
  room.q = { movie, mode, clue: makeClue(movie, mode), hints: makeHints(movie, mode), duration, endsAt: Date.now() + duration };
  for (const h of room.q.hints) if (h.file) photos.fetchPhoto(h.file).catch(() => {}); // warm up so hints open instantly
  for (const p of room.players.values()) { p.solved = false; p.points = 0; p.hints = 0; }
  room.timer = setTimeout(() => endRound(room), duration);
  broadcast(room);
}

function endRound(room) {
  if (room.phase !== 'question') return;
  clearTimeout(room.timer);
  room.phase = 'reveal';
  room.nextAt = Date.now() + REVEAL_MS;
  room.timer = setTimeout(() => nextRound(room), REVEAL_MS);
  broadcast(room);
}

function maybeEndEarly(room) {
  if (room.phase !== 'question') return;
  const online = [...room.players.values()].filter(p => p.conns.size > 0);
  if (online.length && online.every(p => p.solved)) endRound(room);
}

function removePlayer(room, p) {
  for (const res of p.conns) res.end();
  clearTimeout(p.goneTimer);
  room.players.delete(p.id);
  if (!room.players.size) return destroyRoom(room);
  if (room.hostId === p.id) passHost(room);
  broadcast(room);
  maybeEndEarly(room);
}

function passHost(room) {
  const next = [...room.players.values()].find(p => p.conns.size > 0) || [...room.players.values()][0];
  room.hostId = next ? next.id : null;
}

function destroyRoom(room) {
  clearTimeout(room.timer);
  for (const p of room.players.values()) { clearTimeout(p.goneTimer); for (const res of p.conns) res.end(); }
  rooms.delete(room.code);
}

// A player whose connection dropped: give them a few seconds to come back (page refresh, phone sleep).
function onDisconnect(room, p) {
  if (p.conns.size > 0 || !room.players.has(p.id)) return;
  broadcast(room);
  maybeEndEarly(room);
  clearTimeout(p.goneTimer);
  p.goneTimer = setTimeout(() => {
    if (p.conns.size > 0 || !room.players.has(p.id)) return;
    if (room.phase === 'lobby') return removePlayer(room, p);
    if (room.hostId === p.id) { passHost(room); broadcast(room); }
  }, 10000);
}

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    const anyone = [...room.players.values()].some(p => p.conns.size > 0);
    if (!anyone && now - room.lastActive > 10 * 60 * 1000) destroyRoom(room);
  }
}, 60 * 1000).unref();

// ---------- actions ----------
class Oops extends Error {}

function act(body) {
  const action = String(body.action || '');

  if (action === 'create') {
    const room = {
      code: newCode(), hostId: null, players: new Map(), phase: 'lobby',
      settings: { rounds: 8, seconds: 30, mode: 'mixed' },
      round: 0, total: 0, queue: [], used: new Set(), q: null, timer: null, nextAt: null, lastActive: Date.now(),
    };
    rooms.set(room.code, room);
    const p = addPlayer(room, body.name);
    return { room: room.code, id: p.id };
  }

  const room = rooms.get(String(body.room || '').toUpperCase().trim());
  if (!room) throw new Oops('That room does not exist. Check the code.');

  if (action === 'join') {
    if (room.players.size >= MAX_PLAYERS) throw new Oops(`This room is full (${MAX_PLAYERS} players).`);
    const p = addPlayer(room, body.name);
    broadcast(room);
    return { room: room.code, id: p.id };
  }

  const p = room.players.get(String(body.id || ''));
  if (!p) throw new Oops('You are not in this room any more.');
  const isHost = room.hostId === p.id;

  if (action === 'ping') return {};

  if (action === 'leave') { removePlayer(room, p); return {}; }

  if (action === 'settings') {
    if (!isHost || room.phase !== 'lobby') throw new Oops('Only the host can change settings in the lobby.');
    const s = body.settings || {};
    if (ROUND_OPTIONS.includes(s.rounds)) room.settings.rounds = s.rounds;
    if (SECOND_OPTIONS.includes(s.seconds)) room.settings.seconds = s.seconds;
    if (s.mode === 'mixed' || MODES.includes(s.mode)) room.settings.mode = s.mode;
    broadcast(room);
    return {};
  }

  if (action === 'start') {
    if (!isHost || room.phase !== 'lobby') throw new Oops('Only the host can start the game.');
    startGame(room);
    return {};
  }

  if (action === 'again') {
    if (!isHost || room.phase !== 'final') throw new Oops('Only the host can restart.');
    room.phase = 'lobby';
    room.round = 0;
    for (const q of room.players.values()) { q.score = 0; q.solved = false; q.points = 0; q.hints = 0; }
    for (const q of [...room.players.values()]) if (q.conns.size === 0) room.players.delete(q.id);
    broadcast(room);
    return {};
  }

  if (action === 'hint') {
    if (room.phase !== 'question' || p.solved) throw new Oops('No hint available right now.');
    if (p.hints >= room.q.hints.length) throw new Oops('No more hints for this round.');
    p.hints++;
    push(room, p);
    return {};
  }

  if (action === 'guess') {
    const now = Date.now();
    if (room.phase !== 'question' || now > room.q.endsAt) return { result: 'late' };
    if (p.solved) return { result: 'yes', points: p.points };
    if (now - p.lastGuess < 350) return { result: 'slow' };
    p.lastGuess = now;
    const result = check(String(body.guess || '').slice(0, 80), room.q.movie);
    if (result !== 'yes') return { result };
    p.solved = true;
    p.points = scoreFor(room, p, now);
    p.score += p.points;
    broadcast(room);
    maybeEndEarly(room);
    return { result, points: p.points };
  }

  throw new Oops('Unknown action.');
}

// ---------- http ----------
const INDEX = path.join(__dirname, 'public', 'index.html');

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');

  if (req.method === 'GET' && url.pathname === '/') {
    return fs.readFile(INDEX, (err, buf) => {
      if (err) { res.writeHead(500); return res.end('index.html missing'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(buf);
    });
  }

  if (req.method === 'GET' && url.pathname === '/events') {
    const room = rooms.get(String(url.searchParams.get('room') || '').toUpperCase());
    const p = room && room.players.get(String(url.searchParams.get('id') || ''));
    if (!p) { res.writeHead(404); return res.end(); }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 1500\n\n');
    clearTimeout(p.goneTimer);
    p.conns.add(res);
    broadcast(room);
    const beat = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(beat); p.conns.delete(res); onDisconnect(room, p); });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/photo') {
    const room = rooms.get(String(url.searchParams.get('room') || '').toUpperCase());
    const p = room && room.players.get(String(url.searchParams.get('id') || ''));
    const n = Number(url.searchParams.get('n'));
    const hint = p && room.q && Number(url.searchParams.get('r')) === room.round && n < p.hints ? room.q.hints[n] : null;
    if (!hint || !hint.file) { res.writeHead(404); return res.end(); }
    photos.fetchPhoto(hint.file).then(buf => {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=600' });
      res.end(buf);
    }, () => { res.writeHead(502); res.end(); });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api') {
    let raw = '';
    req.on('data', chunk => { raw += chunk; if (raw.length > 4096) req.destroy(); });
    req.on('end', () => {
      try {
        json(res, 200, act(JSON.parse(raw || '{}')));
      } catch (err) {
        if (err instanceof Oops) return json(res, 400, { error: err.message });
        if (err instanceof SyntaxError) return json(res, 400, { error: 'Bad request.' });
        console.error(err);
        json(res, 500, { error: 'Server error.' });
      }
    });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`\nTollywood Talkies is running (${MOVIES.length} movies loaded)\n`);
  console.log(`  On this computer:   http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) console.log(`  Same Wi-Fi friends: http://${ni.address}:${PORT}`);
    }
  }
  console.log('');
  photos.load(MOVIES, sameTitle);
});
