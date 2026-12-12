'use strict';

/*
  Snake Battle - real-time multiplayer (server-authoritative)
  ----------------------------------------------------------
  * Rooms of up to 5 REAL players (no bots at all, ever).
  * Host creates a room and gets a 4-character code.
  * Others type the code to join that exact room.
  * Node.js + ws (pure WebSocket). Static client served from /public.
*/

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

/* ------------------------------ config ------------------------------ */
const PORT = process.env.PORT || 3000;

const ARENA_W = 4200;
const ARENA_H = 4200;

const MAX_PLAYERS = 5;            // hard room cap - real players only, no bots
const TICK_MS = 1000 / 30;        // physics tick
const NET_MS  = 1000 / 15;        // state broadcast rate

const RADIUS      = 12;
const SPACING     = 10;           // distance between body points
const START_LEN   = 10;
const MIN_LEN     = 7;
const MAX_LEN     = 300;
const SPEED       = 3.6;
const BOOST_SPEED = 6.6;
const MAX_TURN    = 0.16;         // rad/tick

const FOOD_MAX = 650;
const FOOD_R   = 6;

const COLORS = ['#ff5252', '#448aff', '#39d98a', '#ffd54f',
                '#b06ef7', '#22d3ee', '#ff9800', '#ff5fa2'];

const rnd = (a, b) => a + Math.random() * (b - a);

/* ------------------------------ static http ------------------------------ */
const PUB = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json'
};

const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  if (p === '/') p = '/index.html';
  const fp = path.normalize(path.join(PUB, p));
  if (!fp.startsWith(PUB)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

/* ------------------------------ rooms ------------------------------ */
const rooms = new Map();

function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no confusing chars
  let c;
  do {
    c = '';
    for (let i = 0; i < 4; i++) c += A[Math.floor(Math.random() * A.length)];
  } while (rooms.has(c));
  return c;
}

function makeRoom() {
  const room = {
    code: newCode(),
    players: new Map(),   // id -> player
    hostId: null,
    running: false,
    food: [],
    spawnIndex: 0,
    netTimer: null,
    tickTimer: null
  };
  rooms.set(room.code, room);
  return room;
}

function genFood(room, n) {
  for (let i = 0; i < n; i++) {
    room.food.push({
      x: rnd(40, ARENA_W - 40),
      y: rnd(40, ARENA_H - 40),
      v: 1 + Math.floor(Math.random() * 3) // 1..3
    });
  }
}

function lobbyPayload(room) {
  const list = [];
  for (const p of room.players.values()) {
    list.push({ id: p.id, name: p.name, host: p.id === room.hostId, color: p.color });
  }
  return { t: 'lobby', code: room.code, max: MAX_PLAYERS, full: list.length >= MAX_PLAYERS, players: list };
}

function send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch (_) {} }
function broadcast(room, obj) { for (const p of room.players.values()) send(p.ws, obj); }

/* ------------------------------ game logic ------------------------------ */
function spawnSnake(room, player) {
  const a = (room.spawnIndex++ / MAX_PLAYERS) * Math.PI * 2;
  const dist = 900;
  const hx = ARENA_W / 2 + Math.cos(a) * dist;
  const hy = ARENA_H / 2 + Math.sin(a) * dist;
  const dir = a + Math.PI;
  const segs = [];
  for (let i = 0; i < START_LEN; i++) {
    segs.push({ x: hx - Math.cos(dir) * i * SPACING, y: hy - Math.sin(dir) * i * SPACING });
  }
  player.snake = { segs, angle: dir, target: dir, len: START_LEN, boosting: false };
  player.alive = true;
  player.score = 0;
  player.deaths = player.deaths || 0;
}

function moveSnake(p) {
  const s = p.snake;
  let d = s.target - s.angle;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  if (d > MAX_TURN) d = MAX_TURN;
  else if (d < -MAX_TURN) d = -MAX_TURN;
  s.angle += d;

  const wantBoost = !!p.input.boost && s.len > MIN_LEN;
  s.boosting = wantBoost;
  const sp = wantBoost ? BOOST_SPEED : SPEED;

  const head = s.segs[0];
  head.x += Math.cos(s.angle) * sp;
  head.y += Math.sin(s.angle) * sp;

  for (let i = 1; i < s.segs.length; i++) {
    const pr = s.segs[i - 1], cu = s.segs[i];
    const dx = pr.x - cu.x, dy = pr.y - cu.y;
    const dd = Math.hypot(dx, dy) || 1e-4;
    const k = SPACING / dd;
    cu.x = pr.x - dx * k;
    cu.y = pr.y - dy * k;
  }

  if (wantBoost) s.len -= 0.10;
  if (s.len < MIN_LEN) s.len = MIN_LEN;

  const target = Math.max(3, Math.round(s.len));
  while (s.segs.length < target) {
    const t = s.segs[s.segs.length - 1];
    s.segs.push({ x: t.x, y: t.y });
  }
  while (s.segs.length > target) s.segs.pop();
}

function eatFood(room, p) {
  const s = p.snake, head = s.segs[0];
  const lim = (RADIUS + FOOD_R) * (RADIUS + FOOD_R);
  for (let i = room.food.length - 1; i >= 0; i--) {
    const f = room.food[i];
    const dx = f.x - head.x, dy = f.y - head.y;
    if (dx * dx + dy * dy < lim) {
      room.food.splice(i, 1);
      p.score += f.v;
      s.len = Math.min(MAX_LEN, s.len + f.v * 0.45);
    }
  }
}

function kill(room, p) {
  if (!p.alive || !p.snake) return;
  const segs = p.snake.segs;
  for (let i = 0; i < segs.length; i += 3) {
    if (room.food.length < FOOD_MAX + 400) {
      room.food.push({ x: segs[i].x, y: segs[i].y, v: 1 + (i % 2) });
    }
  }
  p.alive = false;
  p.snake = null;
  p.input.boost = false;
  p.deaths = (p.deaths || 0) + 1;
  send(p.ws, { t: 'dead', score: Math.round(p.score) });
}

function tick(room) {
  for (const p of room.players.values()) {
    if (p.alive && p.snake) { moveSnake(p); eatFood(room, p); }
  }

  // walls
  for (const p of room.players.values()) {
    if (!p.alive || !p.snake) continue;
    const h = p.snake.segs[0];
    if (h.x < 0 || h.y < 0 || h.x > ARENA_W || h.y > ARENA_H) kill(room, p);
  }

  // body collisions
  const list = [...room.players.values()];
  for (const a of list) {
    if (!a.alive || !a.snake) continue;
    const h = a.snake.segs[0];
    const hitLim = (RADIUS * 0.92 * 2) * (RADIUS * 0.92 * 2);
    for (const b of list) {
      if (b === a || !b.alive || !b.snake) continue;
      const segs = b.snake.segs;
      let hit = false;
      for (let i = 2; i < segs.length; i++) {
        const dx = segs[i].x - h.x, dy = segs[i].y - h.y;
        if (dx * dx + dy * dy < hitLim) { hit = true; break; }
      }
      if (hit) { kill(room, a); break; }
    }
  }

  // keep the arena fed
  if (room.food.length < FOOD_MAX) genFood(room, Math.min(20, FOOD_MAX - room.food.length));
}

function netState(room) {
  const snakes = [], lb = [];
  for (const p of room.players.values()) {
    if (p.snake && p.alive) {
      const segs = p.snake.segs;
      const pts = [];
      for (let i = 0; i < segs.length; i++) pts.push(Math.round(segs[i].x), Math.round(segs[i].y));
      snakes.push({ id: p.id, n: p.name, c: p.color, b: p.snake.boosting ? 1 : 0, x: pts[0], y: pts[1], pts });
      lb.push([p.name, Math.round(p.score + segs.length), p.id]);
    } else {
      lb.push([p.name, Math.round(p.score), p.id, 1]);
    }
  }
  lb.sort((x, y) => y[1] - x[1]);
  const food = [];
  for (const f of room.food) food.push(Math.round(f.x), Math.round(f.y), f.v);
  return { t: 'state', w: ARENA_W, h: ARENA_H, s: snakes, f: food, lb };
}

function startGame(room) {
  room.running = true;
  room.food = [];
  genFood(room, FOOD_MAX);
  room.spawnIndex = 0;
  for (const p of room.players.values()) { p.score = 0; p.input = { target: 0, boost: false }; spawnSnake(room, p); }
  broadcast(room, { t: 'start', w: ARENA_W, h: ARENA_H });
  if (!room.tickTimer) room.tickTimer = setInterval(() => { if (room.running) tick(room); }, TICK_MS);
  if (!room.netTimer) room.netTimer = setInterval(() => { if (room.running) broadcast(room, netState(room)); }, NET_MS);
}

function stopRoom(room) {
  room.running = false;
  clearInterval(room.tickTimer); clearInterval(room.netTimer);
  room.tickTimer = room.netTimer = null;
}

/* ------------------------------ ws wiring ------------------------------ */
let nextId = 1;

function handleMessage(ws, raw) {
  let m;
  try { m = JSON.parse(raw); } catch (_) { return; }
  const room = ws.room;

  switch (m.t) {
    case 'create': {
      if (ws.player) return;
      const room2 = makeRoom();
      const p = addPlayer(room2, ws, m.name);
      if (!p) return;
      room2.hostId = p.id;
      send(ws, { t: 'joined', id: p.id, code: room2.code, host: true });
      broadcast(room2, lobbyPayload(room2));
      break;
    }

    case 'join': {
      if (ws.player) return;
      const code = String(m.code || '').toUpperCase().trim();
      const target = rooms.get(code);
      if (!target) return send(ws, { t: 'error', msg: 'این کد وجود ندارد.' });
      if (target.running) return send(ws, { t: 'error', msg: 'این بازی شروع شده است.' });
      if (target.players.size >= MAX_PLAYERS) return send(ws, { t: 'error', msg: 'اتاق پر است (حداکثر ۵ نفر).' });
      const p = addPlayer(target, ws, m.name);
      if (!p) return;
      send(ws, { t: 'joined', id: p.id, code: target.code, host: false });
      broadcast(target, lobbyPayload(target));
      break;
    }

    case 'start': {
      if (!room || room.hostId !== (ws.player && ws.player.id)) return;
      if (room.players.size < 1) return;
      startGame(room);
      break;
    }

    case 'input': {
      if (!ws.player || !ws.player.snake) return;
      ws.player.input.target = Number(m.a) || 0;
      ws.player.input.boost = !!m.b;
      break;
    }

    case 'respawn': {
      if (!room || !room.running || !ws.player) return;
      if (ws.player.alive) return;
      spawnSnake(room, ws.player);
      send(ws, { t: 'respawned' });
      break;
    }

    default: break;
  }
}

function addPlayer(room, ws, rawName) {
  const name = String(rawName || '').replace(/[<>]/g, '').trim().slice(0, 14) || 'بازیکن';
  const id = nextId++;
  const color = COLORS[(id - 1) % COLORS.length];
  const p = { id, ws, name, color, snake: null, alive: false, score: 0, deaths: 0, input: { target: 0, boost: false } };
  room.players.set(id, p);
  ws.player = p;
  ws.room = room;
  return p;
}

function cleanup(ws) {
  const room = ws.room, p = ws.player;
  if (!room || !p) return;
  room.players.delete(p.id);
  if (room.hostId === p.id) {
    const first = room.players.values().next().value;
    room.hostId = first ? first.id : null;
  }
  if (room.players.size === 0) { stopRoom(room); rooms.delete(room.code); }
  else broadcast(room, lobbyPayload(room));
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (raw) => { try { handleMessage(ws, raw); } catch (e) { console.error(e); } });
  ws.on('close', () => cleanup(ws));
  ws.on('error', () => cleanup(ws));
});

setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false; try { ws.ping(); } catch (_) {}
  });
}, 30000);

server.listen(PORT, () => console.log('Snake Battle running on http://localhost:' + PORT));
