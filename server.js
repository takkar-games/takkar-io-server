// Takkar.io multiplayer server — server-authoritative, zero dependencies.
// Run: node server.js   (PORT env optional, default 8080)
// Clients only send inputs (direction + buttons). The server simulates
// movement, dash, weapons, abilities, coins and kills, so a modified
// client cannot teleport, speed-hack, or edit its own stats.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8080;
const ARENA = 900;
const TICK = 1 / 60;
const MODES = ['classic', 'teams', 'turbo', 'royale', 'kinghill', 'coinrush', 'infected', 'boss', 'sumo'];
const MAPS = ['jungle', 'desert', 'snow', 'lava', 'beach', 'candy', 'city', 'rainbow', 'volcano'];
const CHARACTERS = { ball: { speed: 1, power: 1, dash: 1 }, sher: { speed: .96, power: 1.22, dash: 1 },
  truck: { speed: .92, power: 1.3, dash: .92 }, rocket: { speed: 1.24, power: .94, dash: 1.12 },
  bunny: { speed: 1.1, power: .92, dash: 1.45 }, turtle: { speed: .9, power: 1.08, dash: .95 },
  panda: { speed: .97, power: 1, dash: 1 }, fox: { speed: 1.16, power: 1.02, dash: 1.15 },
  robot: { speed: 1.02, power: 1.16, dash: 1.08 }, dragon: { speed: 1.08, power: 1.28, dash: 1.1 },
  ninja: { speed: 1.2, power: 1.1, dash: 1.35 }, badshah: { speed: 1.05, power: 1.42, dash: 1.05 } };
const WEAPONS = { cannon: .9, boomerang: 1.5, freeze: 2.4, missile: 3.2, hammer: 0, laser: 2.0 };
const ABILITIES = { shockwave: 12, giant: 16, teleport: 10, dome: 13, magnetstorm: 12, timeslow: 15 };
const EMOTES = ['Hello!', 'GG!', "I'm King!", 'Help!'];
const BOT_NAMES = ['Leo', 'Don', 'Rocket', 'Max', 'Blaze', 'Tiger', 'Milo', 'Ace', 'Pip', 'Vince', 'Rocky', 'Lucky', 'Rex', 'Bolt', 'Speedy', 'Danger'];
const MAX_HUMANS = 24, TARGET_ENTITIES = 16, MAX_PAYLOAD = 16384;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const rand = (a, b) => a + Math.random() * (b - a);
const dist2 = (ax, ay, bx, by) => { const dx = ax - bx, dy = ay - by; return dx * dx + dy * dy; };
const radiusOf = e => e.isBoss ? 76 : Math.min(56, 16 + Math.sqrt(Math.max(1, e.mass)) * 1.65);
function sanitizeName(s) {
  s = String(s || 'Player').replace(/<[^>]*>/g, '').replace(/[<>"'`\\]/g, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 14);
  return s || 'Player';
}
function partyCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let out = '';
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) out += chars[bytes[i] % chars.length];
  return out;
}

// ---------- HTTP ----------
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/offline': ['offline.html', 'text/html; charset=utf-8'],
  '/privacy': ['privacy.html', 'text/html; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/icon-maskable-512.png': ['icon-maskable-512.png', 'image/png']
};
const staticCache = {};
for (const [route, [file]] of Object.entries(STATIC)) {
  try { staticCache[route] = fs.readFileSync(path.join(__dirname, 'public', file)); }
  catch { try { staticCache[route] = fs.readFileSync(path.join(__dirname, file)); } catch {} }
}
const server = http.createServer((req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const pathname = (req.url || '/').split('?')[0];
  if (STATIC[pathname] && staticCache[pathname]) {
    res.writeHead(200, { 'Content-Type': STATIC[pathname][1],
      'Cache-Control': pathname === '/' ? 'no-cache' : 'public, max-age=86400' });
    res.end(staticCache[pathname]);
  } else if (pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, players: [...rooms.values()].reduce((n, r) => n + r.humans.size, 0) }));
  } else { res.writeHead(404); res.end('Not found'); }
});

// ---------- WebSocket (RFC6455, text frames) ----------
function wsAccept(key) {
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}
function sendFrame(socket, opcode, payload) {
  if (socket.destroyed) return;
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.alloc(2); header[1] = len; }
  else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  header[0] = 0x80 | opcode;
  socket.write(Buffer.concat([header, payload]));
}
function sendJson(conn, obj) { sendFrame(conn.socket, 0x1, Buffer.from(JSON.stringify(obj))); }

let connSeq = 1;
server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  const key = req.headers['sec-websocket-key'];
  if (url.pathname !== '/ws' || !key) { socket.destroy(); return; }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + wsAccept(key) + '\r\n\r\n');
  socket.setNoDelay(true);
  const conn = { id: connSeq++, socket, buffer: Buffer.alloc(0), fragments: [], room: null, player: null,
    msgWindowStart: Date.now(), msgCount: 0, strikes: 0, alive: true };
  socket.on('data', chunk => {
    conn.buffer = Buffer.concat([conn.buffer, chunk]);
    if (conn.buffer.length > MAX_PAYLOAD * 4) { socket.destroy(); return; }
    parseFrames(conn);
  });
  const cleanup = () => leaveRoom(conn);
  socket.on('close', cleanup);
  socket.on('error', cleanup);
  sendJson(conn, { type: 'welcome', message: 'Connected to Takkar.io server' });
});

function parseFrames(conn) {
  for (;;) {
    const buf = conn.buffer;
    if (buf.length < 2) return;
    const fin = (buf[0] & 0x80) !== 0, opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f, offset = 2;
    if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
    else if (len === 127) {
      if (buf.length < 10) return;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(MAX_PAYLOAD)) { conn.socket.destroy(); return; }
      len = Number(big); offset = 10;
    }
    if (len > MAX_PAYLOAD) { conn.socket.destroy(); return; }
    if (!masked) { conn.socket.destroy(); return; } // RFC6455: client frames must be masked
    if (buf.length < offset + 4 + len) return;
    const mask = buf.slice(offset, offset + 4);
    const payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = buf[offset + 4 + i] ^ mask[i % 4];
    conn.buffer = buf.slice(offset + 4 + len);
    if (opcode === 0x8) { sendFrame(conn.socket, 0x8, Buffer.alloc(0)); conn.socket.end(); return; }
    if (opcode === 0x9) { sendFrame(conn.socket, 0xA, payload); continue; }
    if (opcode === 0xA) continue;
    if (opcode === 0x1 || opcode === 0x0) {
      conn.fragments.push(payload);
      if (fin) {
        const text = Buffer.concat(conn.fragments).toString('utf8');
        conn.fragments = [];
        handleMessage(conn, text);
      }
    }
  }
}

// ---------- Rooms & entities ----------
const rooms = new Map();
let entitySeq = 1;
function makeEntity(name, opts = {}) {
  const a = rand(0, Math.PI * 2), d = rand(0, ARENA - 260);
  return { id: entitySeq++, name, isBot: !!opts.isBot, isBoss: false,
    x: Math.cos(a) * d, y: Math.sin(a) * d, vx: 0, vy: 0, angle: rand(0, 6.28),
    mass: opts.mass || 20, kills: 0, alive: true, respawn: 0, team: opts.team ?? -1,
    skin: opts.skin ?? Math.floor(rand(0, 100)), char: opts.char || 'ball',
    weapon: opts.weapon || 'cannon', ability: opts.ability || 'shockwave',
    dashCd: 0, dashing: 0, weaponCd: rand(.4, 1.2), abilityCd: rand(4, 10),
    shield: false, magnet: 0, turbo: 0, frozen: 0, infected: false,
    hill: 0, matchCoins: 0, lives: 3, lastHit: null, lastHitTime: -99, hammerAngle: rand(0, 6), hammerHitCd: 0,
    input: { angle: 0, move: 0 }, aiTimer: 0, tx: 0, ty: 0, emote: '', emoteT: 0 };
}
function makeRoom(code, mode, map) {
  const room = { code, mode, map, humans: new Map(), bots: [], orbs: [], projectiles: [], beams: [],
    time: 0, arenaR: ARENA, timer: mode === 'coinrush' ? 120 : mode === 'infected' ? 90 : mode === 'kinghill' ? 180 : mode === 'sumo' ? 180 : 0,
    feed: [], events: [], slowUntil: -1, slowBy: null, over: false, created: Date.now(),
    lavaPatches: map === 'volcano' ? Array.from({ length: 4 }, () => {
      const a = rand(0, 6.28), d = rand(160, ARENA - 320);
      return { x: Math.cos(a) * d, y: Math.sin(a) * d, r: rand(95, 135) };
    }) : [] };
  for (let i = 0; i < 170; i++) room.orbs.push(spawnOrb(room));
  if (mode === 'boss') {
    const boss = makeEntity('BOSS EMPEROR', { isBot: true, mass: 230, skin: 99, char: 'badshah' });
    boss.isBoss = true; boss.x = 0; boss.y = -330; room.bots.push(boss);
  }
  if (mode === 'infected') for (let i = 0; i < 3; i++) { const b = makeBot(room); b.infected = true; room.bots.push(b); }
  fillBots(room);
  rooms.set(code, room);
  return room;
}
function makeBot(room) {
  const chars = Object.keys(CHARACTERS), weapons = Object.keys(WEAPONS), abilities = Object.keys(ABILITIES);
  const team = room.mode === 'teams' ? (room.bots.length % 2) : -1;
  return makeEntity(BOT_NAMES[Math.floor(rand(0, BOT_NAMES.length))], { isBot: true, team,
    mass: rand(16, 42), char: chars[Math.floor(rand(0, chars.length))],
    weapon: weapons[Math.floor(rand(0, weapons.length))], ability: abilities[Math.floor(rand(0, abilities.length))] });
}
function fillBots(room) {
  while (room.humans.size + room.bots.length < TARGET_ENTITIES) room.bots.push(makeBot(room));
}
function spawnOrb(room, x, y, value, loot) {
  if (x === undefined) { const a = rand(0, 6.28), d = rand(0, ARENA - 50); x = Math.cos(a) * d; y = Math.sin(a) * d; }
  return { x, y, r: loot ? 7 : rand(4.5, 7.5), value: value || 1, color: Math.floor(rand(0, 6)), loot: !!loot };
}
function allEntities(room) { return [...room.humans.values()].map(h => h.player).concat(room.bots); }
function isEnemy(room, a, b) {
  if (a === b || !b.alive) return false;
  if (room.mode === 'teams' && a.team !== -1 && a.team === b.team) return false;
  if (room.mode === 'infected' && a.infected && b.infected) return false;
  return true;
}
function feed(room, text) { room.feed.unshift(text); if (room.feed.length > 5) room.feed.pop(); }
function event(room, ev) { room.events.push(ev); }

function joinRoom(conn, msg) {
  let room;
  if (msg.action === 'create') {
    let code; do { code = partyCode(); } while (rooms.has(code));
    room = makeRoom(code, MODES.includes(msg.mode) ? msg.mode : 'classic', MAPS.includes(msg.map) ? msg.map : 'jungle');
  } else if (msg.action === 'quick') {
    room = rooms.get('GLOBAL') || makeRoom('GLOBAL', 'classic', MAPS[Math.floor(rand(0, MAPS.length))]);
  } else {
    const code = String(msg.code || '').toUpperCase().trim().slice(0, 8);
    room = rooms.get(code);
    if (!room) { sendJson(conn, { type: 'error', message: 'Party not found. Check the code.' }); return; }
  }
  if (room.humans.size >= MAX_HUMANS) { sendJson(conn, { type: 'error', message: 'Party is full.' }); return; }
  leaveRoom(conn, true);
  const team = room.mode === 'teams' ? (room.humans.size % 2) : -1;
  const player = makeEntity(sanitizeName(msg.name), { team,
    skin: clamp(Math.floor(Number(msg.skin) || 0), 0, 99),
    char: CHARACTERS[msg.char] ? msg.char : 'ball',
    weapon: WEAPONS[msg.weapon] !== undefined ? msg.weapon : 'cannon',
    ability: ABILITIES[msg.ability] ? msg.ability : 'shockwave' });
  if (player.char === 'turtle' || player.char === 'robot') player.shield = true;
  if (player.char === 'panda' || player.char === 'robot') player.magnet = 12;
  if (player.char === 'fox') player.turbo = 8;
  conn.room = room; conn.player = player;
  room.humans.set(conn.id, conn);
  // A human replaces a bot so the arena stays balanced.
  const botIdx = room.bots.findIndex(b => !b.isBoss && !(room.mode === 'infected' && b.infected));
  if (botIdx >= 0 && room.humans.size + room.bots.length > TARGET_ENTITIES) room.bots.splice(botIdx, 1);
  feed(room, player.name + ' joined the arena');
  sendJson(conn, { type: 'joined', code: room.code, mode: room.mode, map: room.map, you: player.id });
}
function leaveRoom(conn, silent) {
  const room = conn.room;
  if (!room) return;
  room.humans.delete(conn.id);
  if (conn.player && !silent) feed(room, conn.player.name + ' left');
  conn.room = null; conn.player = null;
  if (room.humans.size === 0 && room.code !== 'GLOBAL') rooms.delete(room.code);
  else fillBots(room);
}

function handleMessage(conn, text) {
  const now = Date.now();
  if (now - conn.msgWindowStart > 1000) { conn.msgWindowStart = now; conn.msgCount = 0; }
  if (++conn.msgCount > 90) { // input flood protection
    if (++conn.strikes > 3) conn.socket.destroy();
    return;
  }
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  if (!msg || typeof msg.type !== 'string') return;
  if (msg.type === 'join') { joinRoom(conn, msg); return; }
  if (!conn.room || !conn.player) return;
  const p = conn.player, room = conn.room;
  if (msg.type === 'input') {
    // Only direction + buttons are accepted. Any position/mass/coins a
    // modified client sends are ignored by design.
    if (isFinite(msg.angle)) p.input.angle = clamp(Number(msg.angle), -Math.PI * 4, Math.PI * 4);
    p.input.move = msg.move ? 1 : 0;
    if (msg.dash) doDash(room, p);
    if (msg.fire) fireWeapon(room, p);
    if (msg.special) useSpecial(room, p);
  } else if (msg.type === 'emote') {
    if (EMOTES.includes(msg.emote)) { p.emote = msg.emote; p.emoteT = 2.2; }
  } else if (msg.type === 'leave') leaveRoom(conn);
}

// ---------- Gameplay (server authoritative) ----------
function doDash(room, e) {
  if (!e.alive || e.dashCd > 0 || e.frozen > 0 || room.over) return;
  const st = CHARACTERS[e.char] || CHARACTERS.ball;
  e.vx += Math.cos(e.angle) * 515 * st.power;
  e.vy += Math.sin(e.angle) * 515 * st.power;
  e.dashing = .28;
  e.dashCd = (room.mode === 'turbo' ? 1.15 : 2.2) / st.dash;
  if (e.mass > 24) e.mass = Math.max(20, e.mass - 3);
}
function weaponHit(room, attacker, victim, nx, ny, power, massLoss, freeze) {
  if (victim.shield) { victim.shield = false; power *= .3; }
  victim.vx += nx * power; victim.vy += ny * power;
  victim.mass = Math.max(12, victim.mass - (massLoss || 0));
  if (freeze) victim.frozen = Math.max(victim.frozen, freeze);
  victim.lastHit = attacker; victim.lastHitTime = room.time;
  event(room, { t: 'hit', x: victim.x, y: victim.y, victimId: victim.id, attackerId: attacker.id });
  if (room.mode === 'infected' && attacker.infected && !victim.infected) {
    victim.infected = true;
    feed(room, victim.name + ' got infected!');
    if (allEntities(room).every(x => !x.alive || x.infected)) endRoom(room, 'EVERYONE INFECTED!');
  }
}
function fireWeapon(room, e) {
  if (room.mode === 'sumo') return; // Sumo Ring: no weapons, pure takkar
  if (!e.alive || e.weaponCd > 0 || e.frozen > 0 || room.over) return;
  if (e.weapon === 'hammer') { e.weaponCd = .6; return; }
  e.weaponCd = WEAPONS[e.weapon];
  const dx = Math.cos(e.angle), dy = Math.sin(e.angle);
  const sx = e.x + dx * (radiusOf(e) + 14), sy = e.y + dy * (radiusOf(e) + 14);
  if (e.weapon === 'laser') {
    let best = null, bestT = 1e9;
    for (const o of allEntities(room)) {
      if (!isEnemy(room, e, o)) continue;
      const t = (o.x - e.x) * dx + (o.y - e.y) * dy;
      if (t < 0 || t > 560) continue;
      if (dist2(e.x + dx * t, e.y + dy * t, o.x, o.y) < Math.pow(radiusOf(o) + 16, 2) && t < bestT) { best = o; bestT = t; }
    }
    room.beams.push({ x1: sx, y1: sy, x2: e.x + dx * (best ? bestT : 560), y2: e.y + dy * (best ? bestT : 560), life: .16 });
    if (best) weaponHit(room, e, best, dx, dy, 430, 5, 0);
    return;
  }
  const speed = e.weapon === 'missile' ? 440 : e.weapon === 'freeze' ? 650 : 730;
  room.projectiles.push({ x: sx, y: sy, vx: dx * speed + e.vx * .35, vy: dy * speed + e.vy * .35,
    owner: e, type: e.weapon, r: e.weapon === 'missile' ? 13 : 10,
    life: e.weapon === 'boomerang' ? 1.7 : 2.2, age: 0, hitIds: {}, angle: e.angle });
}
function useSpecial(room, e) {
  if (room.mode === 'sumo') return; // Sumo Ring: no abilities either
  if (!e.alive || e.abilityCd > 0 || e.frozen > 0 || room.over) return;
  e.abilityCd = ABILITIES[e.ability];
  const dx = Math.cos(e.angle), dy = Math.sin(e.angle);
  event(room, { t: 'shock', x: e.x, y: e.y, r: radiusOf(e) * 4 });
  if (e.ability === 'shockwave' || e.ability === 'dome') {
    if (e.ability === 'dome') e.shield = true;
    for (const o of allEntities(room)) {
      if (!isEnemy(room, e, o)) continue;
      const ox = o.x - e.x, oy = o.y - e.y, d = Math.sqrt(ox * ox + oy * oy);
      if (d < 320 && d > 0) weaponHit(room, e, o, ox / d, oy / d, (320 - d) * 2.1, 0, 0);
    }
  } else if (e.ability === 'giant') e.mass = Math.min(260, e.mass + 35);
  else if (e.ability === 'teleport') {
    e.x += dx * 285; e.y += dy * 285;
    const dc = Math.sqrt(e.x * e.x + e.y * e.y);
    if (dc > room.arenaR - 70) { e.x *= (room.arenaR - 70) / dc; e.y *= (room.arenaR - 70) / dc; }
    e.vx += dx * 260; e.vy += dy * 260;
  } else if (e.ability === 'magnetstorm') { e.magnet = 10; e.turbo = Math.max(e.turbo, 3); }
  else if (e.ability === 'timeslow') { room.slowUntil = room.time + 4; room.slowBy = e; }
}
function killEntity(room, e) {
  if (!e.alive) return;
  e.alive = false; e.respawn = 2.4;
  if (room.mode === 'sumo') e.lives = Math.max(0, (e.lives || 3) - 1);
  const killer = (e.lastHit && e.lastHit.alive && room.time - e.lastHitTime < 5 && e.lastHit !== e) ? e.lastHit : null;
  event(room, { t: 'ko', x: e.x, y: e.y, name: e.name, victimId: e.id, killerId: killer ? killer.id : null });
  const loot = clamp(Math.round(e.mass / 4), 4, 18);
  for (let i = 0; i < loot; i++) {
    const a = rand(0, 6.28), d = rand(10, 95);
    let lx = e.x + Math.cos(a) * d, ly = e.y + Math.sin(a) * d;
    const ld = Math.sqrt(lx * lx + ly * ly);
    if (ld > room.arenaR - 30) { lx *= (room.arenaR - 40) / ld; ly *= (room.arenaR - 40) / ld; }
    room.orbs.push(spawnOrb(room, lx, ly, 3, true));
  }
  if (killer) {
    killer.kills++; killer.mass = Math.min(260, killer.mass + 6); killer.matchCoins += 10;
    feed(room, killer.name + ' knocked out ' + e.name + '!');
  } else feed(room, e.name + ' fell out of the ring!');
  if (room.mode === 'sumo') {
    feed(room, e.name + ' lost a life — ' + e.lives + ' left');
    const contenders = allEntities(room).filter(x => x.lives > 0);
    if (contenders.length === 1) endRoom(room, contenders[0].name + ' WINS THE SUMO RING!');
  }
  if (e.isBoss) endRoom(room, 'BOSS DEFEATED!');
  if (room.mode === 'royale') {
    const alive = allEntities(room).filter(x => x.alive);
    if (alive.length === 1) endRoom(room, alive[0].name + ' WINS THE BATTLE ROYALE!');
  }
}
function endRoom(room, message) {
  if (room.over) return;
  room.over = true;
  feed(room, message);
  event(room, { t: 'announce', text: message });
  setTimeout(() => { // reset for the next match in the same party
    room.over = false; room.time = 0; room.arenaR = ARENA;
    room.timer = room.mode === 'coinrush' ? 120 : room.mode === 'infected' ? 90 : room.mode === 'kinghill' ? 180 : room.mode === 'sumo' ? 180 : 0;
    for (const e of allEntities(room)) {
      const a = rand(0, 6.28), d = rand(0, ARENA - 280);
      e.x = Math.cos(a) * d; e.y = Math.sin(a) * d; e.vx = e.vy = 0;
      e.mass = e.isBoss ? 230 : 20; e.kills = 0; e.hill = 0; e.matchCoins = 0; e.lives = 3; e.alive = true;
      e.infected = room.mode === 'infected' && e.isBot && room.bots.indexOf(e) < 3;
    }
    feed(room, 'New match started!');
  }, 5000);
}
function botThink(room, b, dt) {
  b.aiTimer -= dt;
  if (b.aiTimer > 0) return;
  b.aiTimer = rand(.18, .38);
  const dc = Math.sqrt(b.x * b.x + b.y * b.y);
  if (dc > room.arenaR - 230) { b.tx = rand(-120, 120); b.ty = rand(-120, 120); return; }
  const ents = allEntities(room);
  let best = null, bestD = 1e12, threat = null, threatD = 1e12;
  for (const o of ents) {
    if (!isEnemy(room, b, o)) continue;
    const d = dist2(b.x, b.y, o.x, o.y);
    if ((o.mass > b.mass * 1.25 || (room.mode === 'infected' && o.infected && !b.infected)) && d < threatD) { threat = o; threatD = d; }
    if (o.mass < b.mass * 1.15 && d < bestD) { best = o; bestD = d; }
  }
  if (threat && threatD < 270 * 270 && !b.isBoss) { b.tx = b.x + (b.x - threat.x) * 2; b.ty = b.y + (b.y - threat.y) * 2; return; }
  if (best && bestD < 380 * 380) {
    b.tx = best.x; b.ty = best.y;
    if (bestD < 200 * 200 && b.dashCd <= 0 && Math.random() < .68) { b.angle = Math.atan2(best.y - b.y, best.x - b.x); doDash(room, b); }
    if (bestD < 430 * 430 && b.weaponCd <= 0 && Math.random() < .5) { b.angle = Math.atan2(best.y - b.y, best.x - b.x); fireWeapon(room, b); }
    return;
  }
  let bo = null, bod = 1e12;
  for (const o of room.orbs) { const d = dist2(b.x, b.y, o.x, o.y); if (d < bod) { bod = d; bo = o; } }
  if (bo) { b.tx = bo.x; b.ty = bo.y; }
}
function moveEntity(room, e, dir, dt) {
  if (!isFinite(e.x) || !isFinite(e.y) || !isFinite(e.vx) || !isFinite(e.vy) || !isFinite(e.mass)) {
    e.x = 0; e.y = 0; e.vx = e.vy = 0; e.mass = 20;
  }
  e.mass = clamp(e.mass, 8, 260);
  e.weaponCd = Math.max(0, e.weaponCd - dt);
  e.abilityCd = Math.max(0, e.abilityCd - dt);
  e.hammerHitCd = Math.max(0, e.hammerHitCd - dt);
  e.hammerAngle += dt * 5.2;
  e.emoteT = Math.max(0, e.emoteT - dt);
  if (e.frozen > 0) { e.frozen -= dt; dir = { x: 0, y: 0 }; }
  if (dir.x || dir.y) {
    e.angle = Math.atan2(dir.y, dir.x);
    const st = CHARACTERS[e.char] || CHARACTERS.ball;
    const accel = 560 * (24 / (24 + e.mass * .14)) * (e.turbo > 0 ? 1.45 : 1) * (room.mode === 'turbo' ? 1.22 : 1) * st.speed;
    e.vx += dir.x * accel * dt; e.vy += dir.y * accel * dt;
  }
  const fr = Math.exp(-1.55 * dt); e.vx *= fr; e.vy *= fr;
  const sp = Math.sqrt(e.vx * e.vx + e.vy * e.vy), maxSp = e.dashing > 0 ? 780 : 445;
  if (sp > maxSp) { e.vx = e.vx / sp * maxSp; e.vy = e.vy / sp * maxSp; }
  e.x += e.vx * dt; e.y += e.vy * dt;
  e.dashCd = Math.max(0, e.dashCd - dt); e.dashing = Math.max(0, e.dashing - dt);
  e.magnet = Math.max(0, e.magnet - dt); e.turbo = Math.max(0, e.turbo - dt);
}
function tickRoom(room, dt) {
  room.time += dt;
  if (room.timer > 0 && !room.over) {
    room.timer -= dt;
    if (room.timer <= 0) {
      if (room.mode === 'coinrush') {
        const top = allEntities(room).sort((a, b) => b.matchCoins - a.matchCoins)[0];
        endRoom(room, top.name + ' WINS COIN RUSH!');
      } else if (room.mode === 'infected') endRoom(room, 'SURVIVORS WIN!');
      else if (room.mode === 'sumo') {
        const top = allEntities(room).sort((a, b) => (b.lives - a.lives) || (b.kills - a.kills) || (b.mass - a.mass))[0];
        endRoom(room, top.name + ' WINS THE SUMO RING!');
      }
      else if (room.mode === 'kinghill') {
        const top = allEntities(room).sort((a, b) => b.hill - a.hill)[0];
        endRoom(room, top.name + ' IS KING OF THE HILL!');
      }
    }
  }
  if (room.mode === 'sumo') room.arenaR = ARENA - (ARENA - 340) * clamp(room.time / 120, 0, 1);
  else if (room.mode === 'royale') room.arenaR = ARENA - (ARENA - 430) * clamp(room.time / 150, 0, 1);
  else {
    const phase = room.time % 60;
    room.arenaR = phase < 40 ? ARENA : phase < 47 ? ARENA - (ARENA - 640) * ((phase - 40) / 7)
      : phase < 56 ? 640 : 640 + (ARENA - 640) * ((phase - 56) / 4);
  }
  if (room.mode === 'kinghill' && !room.over) {
    for (const e of allEntities(room)) {
      if (e.alive && Math.sqrt(e.x * e.x + e.y * e.y) < 235) {
        e.hill += dt * 4;
        if (e.hill >= 100) { endRoom(room, e.name + ' IS KING OF THE HILL!'); break; }
      }
    }
  }
  const ents = allEntities(room);
  for (const e of ents) {
    if (!e.alive) {
      if (room.mode !== 'royale' && !e.isBoss && !room.over && !(room.mode === 'sumo' && e.lives <= 0)) {
        e.respawn -= dt;
        if (e.respawn <= 0) {
          const a = rand(0, 6.28), d = rand(0, room.arenaR - 280);
          e.x = Math.cos(a) * d; e.y = Math.sin(a) * d; e.vx = e.vy = 0;
          e.mass = 20; e.alive = true; e.shield = false; e.frozen = 0;
        }
      }
      continue;
    }
    const slowed = room.time < room.slowUntil && room.slowBy !== e;
    if (e.isBot) {
      botThink(room, e, dt);
      const dx = e.tx - e.x, dy = e.ty - e.y, d = Math.sqrt(dx * dx + dy * dy) || 1;
      moveEntity(room, e, { x: dx / d, y: dy / d }, dt * (slowed ? .42 : 1));
      if (e.abilityCd <= 0 && Math.random() < dt * .06) useSpecial(room, e);
    } else {
      const dir = e.input.move ? { x: Math.cos(e.input.angle), y: Math.sin(e.input.angle) } : { x: 0, y: 0 };
      moveEntity(room, e, dir, dt * (slowed ? .55 : 1));
    }
  }
  // Volcano lava pools drain mass (server-side, like the offline lava zone)
  if (room.lavaPatches.length) for (const e of ents) {
    if (!e.alive) continue;
    for (const lp of room.lavaPatches)
      if (dist2(e.x, e.y, lp.x, lp.y) < lp.r * lp.r) { e.mass = Math.max(12, e.mass - 3.2 * dt); break; }
  }
  // Orbs
  for (let i = room.orbs.length - 1; i >= 0; i--) {
    const orb = room.orbs[i];
    for (const e of ents) {
      if (!e.alive) continue;
      const dx = e.x - orb.x, dy = e.y - orb.y, d2 = dx * dx + dy * dy;
      if (e.magnet > 0 && d2 < 205 * 205 && d2 > 1) { const d = Math.sqrt(d2); orb.x += dx / d * 340 * dt; orb.y += dy / d * 340 * dt; }
      if (d2 < Math.pow(radiusOf(e) + orb.r, 2)) {
        e.mass = Math.min(260, e.mass + orb.value);
        e.matchCoins += orb.loot ? 3 : 1;
        room.orbs.splice(i, 1);
        if (!orb.loot) room.orbs.push(spawnOrb(room));
        break;
      }
    }
  }
  // Projectiles
  for (let i = room.projectiles.length - 1; i >= 0; i--) {
    const pr = room.projectiles[i]; pr.age += dt; pr.life -= dt;
    if (pr.type === 'missile' && pr.owner.alive) {
      let mt = null, mtd = 1e12;
      for (const o of ents) { if (!isEnemy(room, pr.owner, o)) continue;
        const dd = dist2(pr.x, pr.y, o.x, o.y); if (dd < mtd) { mtd = dd; mt = o; } }
      if (mt) {
        const ma = Math.atan2(mt.y - pr.y, mt.x - pr.x), cur = Math.atan2(pr.vy, pr.vx);
        const diff = ((ma - cur + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
        const na = cur + clamp(diff, -3.4 * dt, 3.4 * dt);
        pr.vx = Math.cos(na) * 455; pr.vy = Math.sin(na) * 455; pr.angle = na;
      }
    }
    if (pr.type === 'boomerang' && pr.age > .55 && pr.owner.alive) {
      const ba = Math.atan2(pr.owner.y - pr.y, pr.owner.x - pr.x);
      pr.vx += Math.cos(ba) * 2400 * dt; pr.vy += Math.sin(ba) * 2400 * dt;
      const bs = Math.sqrt(pr.vx * pr.vx + pr.vy * pr.vy);
      if (bs > 760) { pr.vx = pr.vx / bs * 760; pr.vy = pr.vy / bs * 760; }
      if (pr.age > .8 && dist2(pr.x, pr.y, pr.owner.x, pr.owner.y) < Math.pow(radiusOf(pr.owner) + 16, 2)) pr.life = 0;
    }
    pr.x += pr.vx * dt; pr.y += pr.vy * dt; pr.angle = Math.atan2(pr.vy, pr.vx);
    let dead = pr.life <= 0 || Math.sqrt(pr.x * pr.x + pr.y * pr.y) > room.arenaR + 90;
    if (!dead) for (const pv of ents) {
      if (!isEnemy(room, pr.owner, pv) || pr.hitIds[pv.id]) continue;
      if (dist2(pr.x, pr.y, pv.x, pv.y) < Math.pow(radiusOf(pv) + pr.r, 2)) {
        pr.hitIds[pv.id] = true;
        const d = Math.sqrt(pr.vx * pr.vx + pr.vy * pr.vy) || 1, nx = pr.vx / d, ny = pr.vy / d;
        if (pr.type === 'missile') {
          event(room, { t: 'shock', x: pr.x, y: pr.y, r: 170 });
          for (const o of ents) { if (!isEnemy(room, pr.owner, o)) continue;
            const ox = o.x - pr.x, oy = o.y - pr.y, od = Math.sqrt(ox * ox + oy * oy);
            if (od < 175 && od > 0) weaponHit(room, pr.owner, o, ox / od, oy / od, (175 - od) * 2.6, 5, 0); }
          dead = true;
        } else if (pr.type === 'freeze') { weaponHit(room, pr.owner, pv, nx, ny, 240, 2, 1.35); dead = true; }
        else if (pr.type === 'boomerang') weaponHit(room, pr.owner, pv, nx, ny, 390, 4, 0);
        else { weaponHit(room, pr.owner, pv, nx, ny, 440, 5, 0); dead = true; }
        break;
      }
    }
    if (dead) room.projectiles.splice(i, 1);
  }
  for (let i = room.beams.length - 1; i >= 0; i--) { room.beams[i].life -= dt; if (room.beams[i].life <= 0) room.beams.splice(i, 1); }
  // Hammer
  for (const e of ents) {
    if (!e.alive || e.weapon !== 'hammer' || e.hammerHitCd > 0) continue;
    const hx = e.x + Math.cos(e.hammerAngle) * (radiusOf(e) + 42);
    const hy = e.y + Math.sin(e.hammerAngle) * (radiusOf(e) + 42);
    for (const o of ents) {
      if (!isEnemy(room, e, o) || e.hammerHitCd > 0) continue;
      if (dist2(hx, hy, o.x, o.y) < Math.pow(radiusOf(o) + 24, 2)) {
        const dx = o.x - e.x, dy = o.y - e.y, d = Math.sqrt(dx * dx + dy * dy) || 1;
        weaponHit(room, e, o, dx / d, dy / d, 470, 4, 0);
        e.hammerHitCd = .55;
      }
    }
  }
  // Collisions
  for (let i = 0; i < ents.length; i++) for (let j = i + 1; j < ents.length; j++) {
    const a = ents[i], b = ents[j];
    if (!a.alive || !b.alive) continue;
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.sqrt(dx * dx + dy * dy);
    const minD = radiusOf(a) + radiusOf(b);
    if (d > 0 && d < minD) {
      const nx = dx / d, ny = dy / d, overlap = minD - d, total = a.mass + b.mass;
      a.x -= nx * overlap * (b.mass / total); a.y -= ny * overlap * (b.mass / total);
      b.x += nx * overlap * (a.mass / total); b.y += ny * overlap * (a.mass / total);
      const rel = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
      if (rel < 0) {
        const impulse = -1.72 * rel / (1 / a.mass + 1 / b.mass);
        a.vx -= impulse * nx / a.mass; a.vy -= impulse * ny / a.mass;
        b.vx += impulse * nx / b.mass; b.vy += impulse * ny / b.mass;
      }
      dashHit(room, a, b, nx, ny); dashHit(room, b, a, -nx, -ny);
    }
  }
  for (const e of ents) {
    if (e.alive && Math.sqrt(e.x * e.x + e.y * e.y) > room.arenaR + radiusOf(e) * .18) killEntity(room, e);
  }
}
function dashHit(room, attacker, victim, nx, ny) {
  if (attacker.dashing <= 0) return;
  if (!isEnemy(room, attacker, victim)) return;
  if (attacker.vx * nx + attacker.vy * ny < 80) return;
  const st = CHARACTERS[attacker.char] || CHARACTERS.ball;
  const push = (310 + attacker.mass * 2.25) * (attacker.mass / (attacker.mass + victim.mass)) * st.power;
  weaponHit(room, attacker, victim, nx, ny, push, 0, 0);
  attacker.dashing = 0;
}
function snapshot(room) {
  const r1 = v => Math.round(v * 10) / 10;
  const ents = allEntities(room);
  return { type: 'state', code: room.code, mode: room.mode, map: room.map,
    arenaR: Math.round(room.arenaR), time: r1(room.time), timer: Math.max(0, Math.ceil(room.timer)),
    humans: room.humans.size, feed: room.feed, events: room.events.splice(0),
    entities: ents.map(e => ({ id: e.id, name: e.name, x: r1(e.x), y: r1(e.y), vx: r1(e.vx), vy: r1(e.vy),
      angle: r1(e.angle), mass: Math.round(e.mass), kills: e.kills, alive: e.alive, team: e.team,
      skin: e.skin, char: e.char, weapon: e.weapon, isBot: e.isBot, isBoss: e.isBoss,
      infected: e.infected, shield: e.shield, frozen: e.frozen > 0, dashing: e.dashing > 0,
      hill: Math.floor(e.hill), matchCoins: e.matchCoins, lives: e.lives, emote: e.emoteT > 0 ? e.emote : '',
      weaponCd: r1(e.weaponCd), abilityCd: r1(e.abilityCd), dashCd: r1(e.dashCd), hammerAngle: r1(e.hammerAngle) })),
    lavaPatches: room.lavaPatches.map(lp => ({ x: Math.round(lp.x), y: Math.round(lp.y), r: Math.round(lp.r) })),
    orbs: room.orbs.map(o => [Math.round(o.x), Math.round(o.y), Math.round(o.r), o.color, o.loot ? 1 : 0]),
    projectiles: room.projectiles.map(p => ({ x: r1(p.x), y: r1(p.y), angle: r1(p.angle), type: p.type })),
    beams: room.beams.map(b => ({ x1: r1(b.x1), y1: r1(b.y1), x2: r1(b.x2), y2: r1(b.y2) })) };
}

let broadcastCounter = 0;
setInterval(() => {
  for (const room of rooms.values()) tickRoom(room, TICK);
  if (++broadcastCounter % 3 === 0) { // 20 snapshots/sec
    for (const room of rooms.values()) {
      if (!room.humans.size) continue;
      const data = JSON.stringify(snapshot(room));
      for (const conn of room.humans.values()) sendFrame(conn.socket, 0x1, Buffer.from(data));
    }
  }
}, 1000 / 60);
// Heartbeat + idle room cleanup
setInterval(() => {
  for (const [code, room] of rooms) {
    if (room.humans.size === 0 && code !== 'GLOBAL' && Date.now() - room.created > 60000) rooms.delete(code);
    for (const conn of room.humans.values()) sendFrame(conn.socket, 0x9, Buffer.alloc(0));
  }
}, 25000);

server.listen(PORT, () => console.log('Takkar.io multiplayer server on http://localhost:' + PORT));
