#!/usr/bin/env node
/**
 * Bathroom Climb — live duel rooms (1v1 or 2v2) over WebSocket.
 * Caddy: reverse_proxy /api/live-duel* → this port
 */
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { randomBytes } from 'node:crypto';

const PORT = Number(process.env.LIVE_DUEL_PORT || 3848);
const HOST = process.env.LIVE_DUEL_HOST || '127.0.0.1';
const ROOM_TTL_MS = 30 * 60 * 1000;

/** @typedef {'1v1'|'2v2'} Mode */
/** @typedef {{ id: string, name: string, ws: import('ws').WebSocket, ready: boolean, score: number, alive: boolean, dead: boolean, team: 0|1 }} Seat */
/** @typedef {{ code: string, mode: Mode, seats: Seat[], phase: 'lobby'|'countdown'|'playing'|'done', createdAt: number, countdownTimer?: NodeJS.Timeout, throwCooldown: Map<string, number> }} Room */

/** @type {Map<string, Room>} */
const rooms = new Map();

function roomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  const bytes = randomBytes(6);
  for (let i = 0; i < 6; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function maxSeats(mode) {
  return mode === '2v2' ? 4 : 2;
}

function send(ws, payload) {
  if (ws.readyState === 1) ws.send(JSON.stringify(payload));
}

function broadcast(room, payload, exceptId = null) {
  for (const s of room.seats) {
    if (exceptId && s.id === exceptId) continue;
    send(s.ws, payload);
  }
}

function publicSeat(seat) {
  return { id: seat.id, name: seat.name, team: seat.team, ready: seat.ready, score: seat.score };
}

function roster(room) {
  return room.seats.map(publicSeat);
}

function findSeat(room, seatId) {
  return room.seats.find((s) => s.id === seatId) || null;
}

function assignTeam(room) {
  // Fill smaller team first (0 then 1)
  const c0 = room.seats.filter((s) => s.team === 0).length;
  const c1 = room.seats.filter((s) => s.team === 1).length;
  return c0 <= c1 ? 0 : 1;
}

function cleanupRoom(code) {
  const room = rooms.get(code);
  if (!room) return;
  if (room.countdownTimer) clearInterval(room.countdownTimer);
  rooms.delete(code);
}

function tryStart(room) {
  if (room.phase !== 'lobby') return;
  const need = maxSeats(room.mode);
  if (room.seats.length < need) return;
  if (!room.seats.every((s) => s.ready)) return;
  // 2v2: both teams need at least 1 (ideally 2 each when full)
  if (room.mode === '2v2') {
    const t0 = room.seats.filter((s) => s.team === 0).length;
    const t1 = room.seats.filter((s) => s.team === 1).length;
    if (t0 < 1 || t1 < 1) return;
  }
  room.phase = 'countdown';
  let n = 3;
  broadcast(room, { type: 'countdown', n });
  room.countdownTimer = setInterval(() => {
    n -= 1;
    if (n > 0) {
      broadcast(room, { type: 'countdown', n });
      return;
    }
    clearInterval(room.countdownTimer);
    room.countdownTimer = undefined;
    room.phase = 'playing';
    for (const s of room.seats) {
      s.alive = true;
      s.dead = false;
      s.score = 0;
    }
    room.throwCooldown.clear();
    const seed = Date.now() % 100000;
    broadcast(room, {
      type: 'start',
      seed,
      mode: room.mode,
      roster: roster(room),
    });
  }, 1000);
}

function teamScore(room, team) {
  return room.seats.filter((s) => s.team === team).reduce((a, s) => a + s.score, 0);
}

function finishIfReady(room) {
  if (room.phase !== 'playing') return;
  if (!room.seats.every((s) => s.dead)) return;
  room.phase = 'done';
  if (room.mode === '2v2') {
    const a = teamScore(room, 0);
    const b = teamScore(room, 1);
    for (const s of room.seats) {
      const my = s.team === 0 ? a : b;
      const opp = s.team === 0 ? b : a;
      const outcome = my === opp ? 'draw' : my > opp ? 'win' : 'lose';
      send(s.ws, {
        type: 'result',
        outcome,
        mode: '2v2',
        yourScore: s.score,
        peerScore: opp,
        teamScore: my,
        oppTeamScore: opp,
        peerName: `팀${s.team === 0 ? 'B' : 'A'}`,
        roster: roster(room),
      });
    }
    return;
  }
  // 1v1
  const [a, b] = room.seats;
  if (!a || !b) return;
  const aOut = a.score === b.score ? 'draw' : a.score > b.score ? 'win' : 'lose';
  const bOut = a.score === b.score ? 'draw' : b.score > a.score ? 'win' : 'lose';
  send(a.ws, {
    type: 'result',
    outcome: aOut,
    mode: '1v1',
    yourScore: a.score,
    peerScore: b.score,
    peerName: b.name,
    roster: roster(room),
  });
  send(b.ws, {
    type: 'result',
    outcome: bOut,
    mode: '1v1',
    yourScore: b.score,
    peerScore: a.score,
    peerName: a.name,
    roster: roster(room),
  });
}

function leave(ws) {
  const code = ws.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  if (!room) return;
  const idx = room.seats.findIndex((s) => s.id === ws.seatId);
  if (idx < 0) return;
  const leaving = room.seats[idx];
  room.seats.splice(idx, 1);
  broadcast(room, { type: 'peer_left', peer: publicSeat(leaving), roster: roster(room) });
  if (room.seats.length === 0) {
    cleanupRoom(code);
    return;
  }
  if (room.phase === 'countdown' || room.phase === 'playing') {
    if (room.countdownTimer) clearInterval(room.countdownTimer);
    room.phase = 'lobby';
    for (const s of room.seats) s.ready = false;
    broadcast(room, { type: 'lobby', roster: roster(room), mode: room.mode });
  }
}

const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/api/live-duel/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'bathroom-climb-live-duel', rooms: rooms.size }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

const wss = new WebSocketServer({ server, path: '/api/live-duel' });

wss.on('connection', (ws) => {
  ws.roomCode = null;
  ws.seatId = null;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    const type = msg?.type;

    if (type === 'create') {
      leave(ws);
      const mode = msg.mode === '2v2' ? '2v2' : '1v1';
      let code = String(msg.room || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 8);
      if (code.length < 4) {
        code = roomCode();
        while (rooms.has(code)) code = roomCode();
      }
      let room = rooms.get(code);
      if (!room) {
        room = {
          code,
          mode,
          seats: [],
          phase: 'lobby',
          createdAt: Date.now(),
          throwCooldown: new Map(),
        };
        rooms.set(code, room);
      } else {
        if (room.phase !== 'lobby') {
          if (room.countdownTimer) clearInterval(room.countdownTimer);
          room.phase = 'lobby';
          room.seats = room.seats.filter((s) => s.ws.readyState === 1);
          for (const s of room.seats) s.ready = false;
        }
        room.mode = mode;
        room.createdAt = Date.now();
        if (room.seats.length >= maxSeats(mode)) {
          send(ws, { type: 'error', message: '방이 가득 찼어요' });
          return;
        }
      }
      const seat = {
        id: randomBytes(4).toString('hex'),
        name: String(msg.name || '익명').replace(/[<>]/g, '').trim().slice(0, 12) || '익명',
        ws,
        ready: false,
        score: 0,
        alive: true,
        dead: false,
        team: assignTeam(room),
      };
      room.seats.push(seat);
      ws.roomCode = code;
      ws.seatId = seat.id;
      send(ws, {
        type: 'created',
        room: code,
        mode: room.mode,
        you: publicSeat(seat),
        roster: roster(room),
      });
      broadcast(room, { type: 'roster', roster: roster(room), mode: room.mode }, seat.id);
      return;
    }

    if (type === 'join') {
      const code = String(msg.room || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 8);
      if (code.length < 4) {
        send(ws, { type: 'error', message: '방 코드가 올바르지 않아요' });
        return;
      }
      let room = rooms.get(code);
      if (!room) {
        room = {
          code,
          mode: msg.mode === '2v2' ? '2v2' : '1v1',
          seats: [],
          phase: 'lobby',
          createdAt: Date.now(),
          throwCooldown: new Map(),
        };
        rooms.set(code, room);
      }
      if (room.phase !== 'lobby') {
        send(ws, { type: 'error', message: '이미 시작된 방이에요' });
        return;
      }
      if (room.seats.length >= maxSeats(room.mode)) {
        send(ws, { type: 'error', message: '방이 가득 찼어요' });
        return;
      }
      leave(ws);
      const seat = {
        id: randomBytes(4).toString('hex'),
        name: String(msg.name || '익명').replace(/[<>]/g, '').trim().slice(0, 12) || '익명',
        ws,
        ready: false,
        score: 0,
        alive: true,
        dead: false,
        team: assignTeam(room),
      };
      room.seats.push(seat);
      ws.roomCode = code;
      ws.seatId = seat.id;
      send(ws, {
        type: 'joined',
        room: code,
        mode: room.mode,
        you: publicSeat(seat),
        roster: roster(room),
      });
      broadcast(room, { type: 'roster', roster: roster(room), mode: room.mode }, seat.id);
      return;
    }

    if (type === 'set_mode') {
      const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
      if (!room || room.phase !== 'lobby') return;
      const mode = msg.mode === '2v2' ? '2v2' : '1v1';
      if (room.seats.length > maxSeats(mode)) {
        send(ws, { type: 'error', message: '인원이 많아서 1대1로 바꿀 수 없어요' });
        return;
      }
      room.mode = mode;
      // rebalance teams
      room.seats.forEach((s, i) => {
        s.team = mode === '1v1' ? (i === 0 ? 0 : 1) : i % 2 === 0 ? 0 : 1;
        s.ready = false;
      });
      broadcast(room, { type: 'roster', roster: roster(room), mode: room.mode });
      return;
    }

    const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
    if (!room) return;
    const seat = findSeat(room, ws.seatId);
    if (!seat) return;

    if (type === 'ready') {
      seat.ready = Boolean(msg.ready !== false);
      broadcast(room, { type: 'roster', roster: roster(room), mode: room.mode });
      send(ws, { type: 'ready_ok', ready: seat.ready });
      tryStart(room);
      return;
    }

    if (type === 'state' && room.phase === 'playing') {
      seat.score = Math.max(0, Math.floor(Number(msg.score) || 0));
      seat.alive = msg.alive !== false;
      broadcast(
        room,
        {
          type: 'peer_state',
          id: seat.id,
          name: seat.name,
          team: seat.team,
          x: Number(msg.x) || 0,
          y: Number(msg.y) || 0,
          rotZ: Number(msg.rotZ) || 0,
          side: msg.side >= 0 ? 1 : -1,
          mode: msg.mode || 'attached',
          score: seat.score,
          alive: seat.alive,
        },
        seat.id
      );
      return;
    }

    if (type === 'throw' && room.phase === 'playing' && room.mode === '2v2') {
      const now = Date.now();
      const last = room.throwCooldown.get(seat.id) || 0;
      if (now - last < 8000) {
        send(ws, { type: 'throw_denied', waitMs: 8000 - (now - last) });
        return;
      }
      room.throwCooldown.set(seat.id, now);
      const payload = {
        type: 'team_throw',
        fromId: seat.id,
        fromName: seat.name,
        fromTeam: seat.team,
        kind: ['slipper', 'shampoo', 'soap', 'cup', 'brush'][Math.floor(Math.random() * 5)],
        startX: Number(msg.startX) || 0,
        startY: Number(msg.startY) || 0,
        vx: Number(msg.vx) || 0,
        vy: Number(msg.vy) || 0,
      };
      broadcast(room, payload);
      return;
    }

    if (type === 'dead' && room.phase === 'playing') {
      seat.dead = true;
      seat.alive = false;
      seat.score = Math.max(seat.score, Math.floor(Number(msg.score) || 0));
      broadcast(room, {
        type: 'peer_dead',
        id: seat.id,
        score: seat.score,
        peer: publicSeat(seat),
        roster: roster(room),
      });
      finishIfReady(room);
    }
  });

  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.createdAt > ROOM_TTL_MS) cleanupRoom(code);
  }
}, 60_000);

server.listen(PORT, HOST, () => {
  console.log(`live-duel listening on http://${HOST}:${PORT}/api/live-duel`);
});
