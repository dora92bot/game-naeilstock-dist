#!/usr/bin/env node
/**
 * Bathroom Climb — live duel rooms (1v1, 2v2, 4v4 team, or 8-player ffa) over WebSocket.
 * Caddy: reverse_proxy /api/live-duel* → this port
 */
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { randomBytes } from 'node:crypto';

const PORT = Number(process.env.LIVE_DUEL_PORT || 3848);
const HOST = process.env.LIVE_DUEL_HOST || '127.0.0.1';
const ROOM_TTL_MS = 30 * 60 * 1000;
/** One live match lasts this long (default 3 minutes); the highest score at time-up wins. */
const MATCH_MS = Math.max(30, Number(process.env.LIVE_MATCH_SECONDS || 180)) * 1000;

/** @typedef {'1v1'|'2v2'|'4v4'|'ffa'} Mode */
/** @typedef {{ id: string, name: string, ws: import('ws').WebSocket, ready: boolean, score: number, alive: boolean, dead: boolean, team: 0|1 }} Seat */
/** @typedef {{ code: string, mode: Mode, seats: Seat[], phase: 'lobby'|'countdown'|'playing'|'done', createdAt: number, countdownTimer?: NodeJS.Timeout, matchTimer?: NodeJS.Timeout, ultCooldown: Map<string, number>, throwCooldown: Map<string, number>, skillCooldown: Map<string, number>, takenItems: Set<string>, charges: Set<string> }} Room */

/** @type {Map<string, Room>} */
const rooms = new Map();

function roomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  const bytes = randomBytes(6);
  for (let i = 0; i < 6; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function normalizeMode(m) {
  return m === 'ffa' ? 'ffa' : m === '4v4' ? '4v4' : m === '2v2' ? '2v2' : '1v1';
}

function normalizeMap(m) {
  const n = Number(m);
  return n >= 2 && n <= 10 ? n : 1;
}

function teamCap(mode) {
  if (mode === '4v4') return 4;
  if (mode === '2v2') return 2;
  if (mode === '1v1') return 1;
  return 8;
}

function normalizeRace(value) {
  return value === 'speed' || value === 'hold' ? value : 'score';
}

function speedGoalMeters(mapId) {
  if (mapId === 2 || mapId === 5 || mapId === 9) return 40;
  if (mapId === 4 || mapId === 6 || mapId === 8) return 70;
  return 55;
}

function matchMs(room) {
  if (room.race === 'speed') return 90_000;
  if (room.race === 'hold') return 120_000;
  return MATCH_MS;
}

function holdTenths(room, now = Date.now()) {
  if (!room.startedAt) return 0;
  return Math.max(0, Math.floor((now - room.startedAt) / 100));
}

function rankValue(room, seat) {
  if (room.race === 'speed') return Number(seat.y) || 0;
  if (room.race === 'hold') return (Number(seat.score) || 0) + (Number(seat.y) || 0) * 0.001;
  return seat.score;
}

function resultScore(room, seat) {
  if (room.race === 'speed') return Math.round((Number(seat.y) || 0) * 10) / 10;
  if (room.race === 'hold') return Math.round(Number(seat.score) || 0) / 10;
  return seat.score;
}

function normalizeBotDiff(value) {
  return value === 'easy' || value === 'hard' ? value : 'normal';
}

function botTune(room) {
  const diff = normalizeBotDiff(room.botDiff);
  if (diff === 'easy') {
    return { pace: 0.7, jump: 1.4, skill: 1.55, throw: 1.5, catchUp: 0.35, ultAt: 34, aim: 2.2 };
  }
  if (diff === 'hard') {
    return { pace: 1.16, jump: 0.74, skill: 0.72, throw: 0.78, catchUp: 1.55, ultAt: 12, aim: 0.28 };
  }
  return { pace: 0.94, jump: 1, skill: 1, throw: 1, catchUp: 1, ultAt: 20, aim: 0.8 };
}

function lobbyInfo(room) {
  return {
    roster: roster(room),
    mode: room.mode,
    map: room.mapId || 1,
    race: room.race || 'score',
    bots: Boolean(room.wantBots),
    botDiff: normalizeBotDiff(room.botDiff),
  };
}

/** Team-vs-team modes (2v2, 4v4). */
function isTeamMode(mode) {
  return mode === '2v2' || mode === '4v4';
}

/** Modes where players can throw bathroom junk at others. */
function allowsThrow(mode) {
  return mode !== '1v1';
}

function maxSeats(mode) {
  return mode === 'ffa' || mode === '4v4' ? 8 : mode === '2v2' ? 4 : 2;
}

/** 4v4 / ffa start once at least 2 players are in and everyone is ready. */
function minSeatsToStart(mode) {
  return mode === 'ffa' || mode === '4v4' ? 2 : maxSeats(mode);
}

const ALLOWED_CHARS = new Set([
  'frog',
  'ducky',
  'axolotl',
  'sphere',
  'capybara',
  'octopus',
  'seal',
  'goldfrog',
  'penguin',
  'bunny',
  'hedgehog',
  'cat',
  'panda',
  'chick',
]);

function send(ws, payload) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(payload));
}

function broadcast(room, payload, exceptId = null) {
  for (const s of room.seats) {
    if (exceptId && s.id === exceptId) continue;
    send(s.ws, payload);
  }
}

/** True when another seat in the room uses the same character. */
function isDupeChar(room, seat) {
  if (!room) return false;
  return room.seats.some((o) => o.id !== seat.id && (o.char || 'frog') === (seat.char || 'frog'));
}

function publicSeat(seat, room = null) {
  return {
    id: seat.id,
    name: seat.name,
    team: seat.team,
    ready: seat.ready,
    score: seat.score,
    char: seat.char || 'frog',
    dupe: isDupeChar(room, seat),
  };
}

function roster(room) {
  return room.seats.map((s) => publicSeat(s, room));
}

function findSeat(room, seatId) {
  return room.seats.find((s) => s.id === seatId) || null;
}

function assignTeam(room) {
  if (room.mode === 'ffa') return 0;
  // Fill smaller team first (0 then 1)
  const c0 = room.seats.filter((s) => s.team === 0).length;
  const c1 = room.seats.filter((s) => s.team === 1).length;
  return c0 <= c1 ? 0 : 1;
}

function clearMatchTimer(room) {
  if (room.matchTimer) {
    clearTimeout(room.matchTimer);
    room.matchTimer = undefined;
  }
}

function cleanupRoom(code) {
  const room = rooms.get(code);
  if (!room) return;
  if (room.countdownTimer) clearInterval(room.countdownTimer);
  clearMatchTimer(room);
  rooms.delete(code);
}

const BOT_LINK = { readyState: 1, send() {} };
const BOT_CHARS = [
  'frog',
  'ducky',
  'penguin',
  'bunny',
  'hedgehog',
  'cat',
  'panda',
  'chick',
  'octopus',
  'seal',
  'capybara',
  'axolotl',
  'sphere',
  'goldfrog',
];
const BOT_NAMES = {
  frog: '개구리봇',
  ducky: '러버덕봇',
  penguin: '펭귄봇',
  bunny: '토끼봇',
  hedgehog: '고슴봇',
  cat: '고양이봇',
  panda: '판다봇',
  chick: '병아리봇',
  octopus: '문어봇',
  seal: '물범봇',
  capybara: '카피봇',
  axolotl: '우파봇',
  sphere: '버블봇',
  goldfrog: '황금봇',
};
const MAP_WATER_MULT = {
  1: 1,
  2: 0.76,
  3: 1,
  4: 1.16,
  5: 0.9,
  6: 0.92,
  7: 1,
  8: 1.24,
  9: 0.68,
  10: 1.08,
};
const ATTACH_X = 3.18;
const BOT_GRAVITY = 26;

function seatY(seat) {
  return Number(seat.liveY ?? seat.y) || 1.5;
}

function isEnemySeat(room, a, b) {
  if (!a || !b || a.id === b.id) return false;
  if (room.mode === 'ffa') return true;
  return a.team !== b.team;
}

function liveWaterY(room, now = Date.now()) {
  if (!room.startedAt) return -2.8;
  const duration = matchMs(room) / 1000;
  const elapsed = Math.max(0, (now - room.startedAt) / 1000);
  const rushFrom = Math.max(0, duration - 30);
  const normal = Math.min(elapsed, rushFrom);
  const rush = Math.max(0, elapsed - rushFrom);
  const easeSec = Math.min(normal, 16);
  const steadySec = Math.max(0, normal - 16);
  const mult = MAP_WATER_MULT[room.mapId] || 1;
  return (
    -2.8 +
    (easeSec * 1.05 * 0.7 + steadySec * 1.05 + rush * 1.05 * 1.6) * mult +
    (room.flood || 0)
  );
}

function freeBotChar(room, exceptId = null) {
  const used = new Set(
    room.seats.filter((s) => s.id !== exceptId).map((s) => s.char || 'frog')
  );
  return BOT_CHARS.find((c) => !used.has(c)) || 'penguin';
}

function makeBotSeat(room, index) {
  const char = freeBotChar(room);
  const side = index % 2 === 0 ? -1 : 1;
  return {
    id: randomBytes(4).toString('hex'),
    name: BOT_NAMES[char] || '봇',
    ws: BOT_LINK,
    bot: true,
    ready: true,
    score: 0,
    y: 1.5,
    liveY: 1.5,
    x: side * ATTACH_X,
    alive: true,
    dead: false,
    team: assignTeam(room),
    char,
    ai: null,
  };
}

function syncBotChars(room) {
  for (const seat of room.seats) {
    if (!seat.bot) continue;
    if (!room.seats.some((o) => o.id !== seat.id && (o.char || 'frog') === (seat.char || 'frog'))) {
      continue;
    }
    seat.char = freeBotChar(room, seat.id);
    seat.name = BOT_NAMES[seat.char] || '봇';
    seat.ready = true;
  }
}

function fillBots(room) {
  room.wantBots = true;
  room.seats = room.seats.filter((s) => !s.bot);
  let guard = 0;
  while (room.seats.length < maxSeats(room.mode) && guard < 12) {
    room.seats.push(makeBotSeat(room, room.seats.length));
    guard += 1;
  }
  syncBotChars(room);
  for (const s of room.seats) {
    if (s.bot) s.ready = true;
  }
}

function dropOneBot(room) {
  const idx = room.seats.findIndex((s) => s.bot);
  if (idx < 0) return false;
  room.seats.splice(idx, 1);
  return true;
}

function armBots(room) {
  const water = liveWaterY(room);
  const tune = botTune(room);
  room.seats.forEach((seat, index) => {
    if (!seat.bot) return;
    const side = index % 2 === 0 ? -1 : 1;
    seat.dead = false;
    seat.alive = true;
    seat.score = 0;
    seat.y = 1.5;
    seat.liveY = 1.5;
    seat.x = side * ATTACH_X;
    seat.ai = {
      pace: (0.86 + (index % 5) * 0.05) * tune.pace,
      slide: 0.34 + (index % 4) * 0.05,
      jumpEvery: (0.32 + (index % 3) * 0.08) * tune.jump,
      catchUp: tune.catchUp,
      skillGap: tune.skill,
      throwGap: tune.throw,
      ultAt: tune.ultAt + (index % 4),
      aim: tune.aim,
      side,
      mode: 'attached',
      x: side * ATTACH_X,
      y: 1.5,
      rotZ: side * 0.16,
      nextJump: 0.2 + index * 0.07,
      jumpT: 0,
      jumpDur: 0.46,
      jumpFromX: side * ATTACH_X,
      jumpToX: side * ATTACH_X,
      jumpFromY: 1.5,
      jumpVy: 0,
      nextSkill: 2.4 + index * 0.45,
      nextThrow: 2.6 + index * 0.35,
      stunUntil: 0,
      immuneUntil: 0,
      ultDone: false,
      water,
    };
  });
  room.pendingHits = [];
}

function killBot(room, seat) {
  if (!seat.bot || seat.dead || room.phase !== 'playing') return;
  seat.dead = true;
  seat.alive = false;
  seat.score =
    room.race === 'hold'
      ? Math.max(seat.score, holdTenths(room))
      : Math.max(seat.score, Math.floor(seatY(seat) * 10));
  broadcast(room, {
    type: 'peer_dead',
    id: seat.id,
    score: seat.score,
    peer: publicSeat(seat),
    roster: roster(room),
  });
  maybeFinishHold(room);
  finishIfReady(room);
}

function hitBot(room, seat, meters, stunSec, fromSeat = null, how = '공격') {
  if (!seat?.bot || seat.dead || !seat.ai || room.phase !== 'playing') return false;
  const now = Date.now();
  if (now < seat.ai.immuneUntil) return false;
  const water = liveWaterY(room, now);
  const floor = water + 0.7;
  const before = seat.ai.y;
  seat.ai.y = Math.max(floor, seat.ai.y - meters);
  seat.liveY = seat.ai.y;
  seat.y = Math.max(Number(seat.y) || 0, seat.ai.y);
  seat.ai.mode = 'knocked';
  seat.ai.jumpT = 0.42;
  seat.ai.rotZ = (seat.ai.rotZ || 0) + 1.4;
  seat.ai.stunUntil = (now - (room.startedAt || now)) / 1000 + stunSec;
  seat.ai.immuneUntil = now + 700;
  if (fromSeat) {
    broadcast(room, {
      type: 'peer_hit',
      fromId: fromSeat.id,
      fromName: fromSeat.name,
      targetId: seat.id,
      targetName: seat.name,
      how,
      meters: Math.max(0, Math.round((before - seat.ai.y) * 10) / 10),
    });
  }
  publishBotState(room, seat);
  if (seat.ai.y <= water + 0.28) killBot(room, seat);
  return true;
}

function highestY(room) {
  return room.seats.reduce((m, s) => (s.dead ? m : Math.max(m, seatY(s))), -Infinity);
}

function pickSkillTarget(room, fromSeat, wantedId, range) {
  const enemies = room.seats.filter(
    (seat) => !seat.dead && isEnemySeat(room, fromSeat, seat) && Math.abs(seatY(seat) - seatY(fromSeat)) <= range
  );
  if (wantedId) return enemies.find((seat) => seat.id === wantedId) || null;
  if (!enemies.length) return null;
  enemies.sort((a, b) => Math.abs(seatY(a) - seatY(fromSeat)) - Math.abs(seatY(b) - seatY(fromSeat)));
  return enemies[0];
}

function applyAttackToBots(room, fromSeat, range, meters, stunSec, empowered, how = '스킬', targetId = '') {
  const fromY = seatY(fromSeat);
  const top = highestY(room);
  for (const seat of room.seats) {
    if (!seat.bot || !isEnemySeat(room, fromSeat, seat)) continue;
    if (targetId && seat.id !== targetId) continue;
    if (Math.abs(seatY(seat) - fromY) > range) continue;
    const leader = seatY(seat) >= top - 0.05;
    hitBot(room, seat, meters + (leader ? 1 : 0) + (empowered ? 1 : 0), stunSec, fromSeat, how);
  }
}

function publishBotState(room, seat) {
  const ai = seat.ai;
  if (!ai) return;
  seat.x = ai.x;
  seat.liveY = ai.y;
  seat.y = Math.max(Number(seat.y) || 0, ai.y);
  if (room.race === 'hold') seat.score = Math.max(seat.score, holdTenths(room));
  else seat.score = Math.max(seat.score, Math.floor(ai.y * 10));
  seat.alive = !seat.dead;
  broadcast(room, {
    type: 'peer_state',
    id: seat.id,
    name: seat.name,
    team: seat.team,
    char: seat.char || 'frog',
    x: ai.x,
    y: ai.y,
    rotZ: ai.rotZ,
    side: ai.side,
    mode: ai.mode,
    score: seat.score,
    alive: seat.alive,
    charge: room.charges.has(seat.id),
  });
}

function botTarget(room, seat) {
  const enemies = room.seats.filter((s) => !s.dead && isEnemySeat(room, seat, s));
  if (!enemies.length) return null;
  const humans = enemies
    .filter((s) => !s.bot && Math.abs(seatY(s) - seatY(seat)) <= 22)
    .sort((a, b) => Math.abs(seatY(a) - seatY(seat)) - Math.abs(seatY(b) - seatY(seat)));
  // 사람은 화면 안에 있으면 자주 노린다. 나머지는 가까운 봇을 친다.
  if (humans.length && Math.random() < 0.85) return humans[0];
  enemies.sort((a, b) => Math.abs(seatY(a) - seatY(seat)) - Math.abs(seatY(b) - seatY(seat)));
  return enemies[0];
}

function beginBotJump(ai, sec, gain) {
  ai.jumpFromX = ai.x;
  ai.jumpFromY = ai.y;
  ai.side = ai.side === 1 ? -1 : 1;
  ai.jumpToX = ai.side * ATTACH_X;
  ai.jumpDur = 0.4 + Math.random() * 0.12;
  ai.jumpVy = (gain + 0.5 * BOT_GRAVITY * ai.jumpDur * ai.jumpDur) / ai.jumpDur;
  ai.jumpT = 0;
  ai.mode = 'jumping';
  ai.nextJump = sec + ai.jumpDur + ai.jumpEvery * (0.4 + Math.random() * 1.2);
}

function tickBot(room, seat, now) {
  const ai = seat.ai;
  if (!ai || seat.dead) return;
  const dt = 0.05;
  const sec = Math.max(0, (now - room.startedAt) / 1000);
  const water = liveWaterY(room, now);
  ai.water = water;
  if (ai.y < water + 0.26 && sec > 2) {
    killBot(room, seat);
    return;
  }

  const foe = botTarget(room, seat);
  const human = room.seats.find((s) => !s.bot && !s.dead);
  const foeY = foe ? seatY(foe) : ai.y;
  const humanY = human ? seatY(human) : foeY;
  const behind = Math.max(foeY, humanY) - ai.y;
  const ahead = ai.y - Math.max(foeY, humanY);

  if (ai.mode === 'knocked') {
    ai.jumpT -= dt;
    ai.y -= (2.2 + Math.random()) * dt;
    ai.rotZ += 8 * dt;
    if (ai.jumpT <= 0) {
      ai.mode = 'attached';
      ai.x = ai.side * ATTACH_X;
      ai.rotZ = ai.side * 0.16;
    }
  } else if (ai.mode === 'jumping') {
    ai.jumpT += dt;
    const u = Math.min(1, ai.jumpT / ai.jumpDur);
    ai.x = ai.jumpFromX + (ai.jumpToX - ai.jumpFromX) * u;
    ai.y = ai.jumpFromY + ai.jumpVy * ai.jumpT - 0.5 * BOT_GRAVITY * ai.jumpT * ai.jumpT;
    ai.rotZ = ai.side * (0.08 + 0.22 * Math.sin(u * Math.PI));
    if (u >= 1) {
      ai.mode = 'attached';
      ai.x = ai.jumpToX;
      ai.y = Math.max(1.5, ai.jumpFromY + (ai.jumpVy * ai.jumpDur - 0.5 * BOT_GRAVITY * ai.jumpDur * ai.jumpDur));
      ai.rotZ = ai.side * 0.16;
    }
  } else if (sec >= ai.stunUntil) {
    const slide = ai.slide * (ahead > 3.5 ? 1.45 : behind > 2.5 ? 0.3 : 1);
    ai.y = Math.max(water + 0.45, ai.y - slide * dt);
    if (behind > 4.2) ai.y += Math.min(3.4, behind - 2.4) * (ai.catchUp || 1) * dt;
    ai.x = ai.side * ATTACH_X;
    ai.rotZ = ai.side * 0.14;
    if (sec >= ai.nextJump) {
      let gain = (2.05 + Math.random() * 1.05) * ai.pace;
      if (behind > 2.2) gain += (0.7 + Math.random() * 0.6) * (ai.catchUp || 1);
      if (ahead > 3.4) gain *= 0.68;
      beginBotJump(ai, sec, gain);
    }
  }

  ai.y = Math.max(1.2, ai.y);
  if (human && !seat.dead) {
    const diff = normalizeBotDiff(room.botDiff);
    const pack = diff === 'easy' ? 10.5 : diff === 'hard' ? 6.2 : 8;
    const gap = seatY(human) - ai.y;
    if (gap > pack) ai.y += Math.min(9.5, (gap - pack) * 3.6) * dt;
  }
  if (ai.y < water + 0.26 && sec > 2) {
    killBot(room, seat);
    return;
  }

  if (sec >= ai.nextSkill && ai.mode !== 'knocked') {
    ai.nextSkill = sec + (4.8 + Math.random() * 2.2) * (ai.skillGap || 1);
    const empowered = room.charges.has(seat.id);
    if (empowered) room.charges.delete(seat.id);
    const skillTarget = pickSkillTarget(room, seat, '', 16);
    broadcast(
      room,
      {
        type: 'skill_attack',
        fromId: seat.id,
        fromName: seat.name,
        fromTeam: seat.team,
        char: seat.char || 'frog',
        empowered,
        fromBot: true,
        targetId: skillTarget?.id || '',
      },
      seat.id
    );
    const flood = seat.char === 'ducky' ? 1.1 : seat.char === 'chick' ? 0.9 : 0;
    if (flood) {
      const delta = empowered ? flood * 1.35 : flood;
      room.flood = (room.flood || 0) + delta;
      broadcast(room, { type: 'water_shift', delta });
    }
    if (skillTarget?.bot) applyAttackToBots(room, seat, 16, 1.8, 0.45, empowered, '스킬', skillTarget.id);
  }

  if (allowsThrow(room.mode) && sec >= ai.nextThrow && ai.mode !== 'knocked' && foe) {
    ai.nextThrow = sec + (5.0 + Math.random() * 1.4) * (ai.throwGap || 1);
    const empowered = room.charges.has(seat.id);
    if (empowered) room.charges.delete(seat.id);
    room.throwCooldown.set(seat.id, now);
    const startX = ai.x;
    const startY = ai.y + 0.3;
    const miss = foe.bot ? ai.aim || 0.8 : Math.min(ai.aim || 0.8, 0.28);
    const aimX = (Number(foe.x) || -ai.side * ATTACH_X) + (Math.random() - 0.5) * miss;
    const aimY = seatY(foe) + (Math.random() - 0.5) * miss;
    const travel = 1.15;
    broadcast(room, {
      type: 'team_throw',
      fromId: seat.id,
      fromName: seat.name,
      fromTeam: seat.team,
      kind: ['slipper', 'shampoo', 'soap', 'cup', 'brush'][Math.floor(Math.random() * 5)],
      startX,
      startY,
      vx: (aimX - startX) / travel,
      vy: (aimY - startY) / travel + 0.5 * 1.55 * travel,
      empowered,
      targetId: foe.id,
    });
    if (foe.bot) {
      room.pendingHits = room.pendingHits || [];
      room.pendingHits.push({
        fromId: seat.id,
        targetId: foe.id,
        y: aimY,
        empowered,
        at: now + 1430,
      });
    }
  }

  if (!ai.ultDone && sec > (ai.ultAt || 20) && ai.mode !== 'knocked') {
    ai.ultDone = true;
    broadcast(
      room,
      {
        type: 'ultimate_attack',
        fromId: seat.id,
        fromName: seat.name,
        fromTeam: seat.team,
        char: seat.char || 'frog',
        empowered: false,
        fromBot: true,
      },
      seat.id
    );
    applyAttackToBots(room, seat, 12, 3, 1.2, false, '궁극기');
  }

  publishBotState(room, seat);
  maybeFinishSpeed(room);
}

function tickRooms() {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (room.phase !== 'playing' || !room.startedAt) continue;
    if (room.pendingHits?.length) {
      const due = [];
      room.pendingHits = room.pendingHits.filter((hit) => {
        if (hit.at > now) return true;
        due.push(hit);
        return false;
      });
      for (const hit of due) {
        const from = findSeat(room, hit.fromId);
        if (!from) continue;
        const named = hit.targetId ? findSeat(room, hit.targetId) : null;
        const candidates = named ? [named] : room.seats;
        for (const seat of candidates) {
          if (!seat.bot || seat.dead || !isEnemySeat(room, from, seat)) continue;
          if (Math.abs(seatY(seat) - hit.y) > 1.15 || seat.ai?.mode === 'jumping') {
            broadcast(room, {
              type: 'throw_miss',
              fromName: from.name,
              targetName: seat.name,
            });
            continue;
          }
          const leader = seatY(seat) >= highestY(room) - 0.05;
          hitBot(room, seat, 2.4 + (leader ? 1 : 0) + (hit.empowered ? 1 : 0), 0.25, from, '투척');
          break;
        }
      }
    }
    for (const seat of room.seats) {
      if (seat.bot) tickBot(room, seat, now);
    }
  }
}

/** Time is up: everyone's current score counts, then the result is announced. */
function endMatchByTime(room) {
  room.matchTimer = undefined;
  if (room.phase !== 'playing') return;
  const tenths = holdTenths(room);
  for (const s of room.seats) {
    if (room.race === 'hold' && !s.dead) s.score = Math.max(s.score, tenths);
    s.dead = true;
    s.alive = false;
  }
  finishIfReady(room);
}

function tryStart(room) {
  if (room.phase !== 'lobby') return;
  const need = minSeatsToStart(room.mode);
  if (room.seats.length < need) return;
  if (!room.seats.every((s) => s.ready)) return;
  // every player must use a different character
  if (room.seats.some((s) => isDupeChar(room, s))) return;
  // team modes: both teams need at least 1 player
  if (room.mode !== 'ffa') {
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
      s.y = 1.5;
    }
    room.throwCooldown.clear();
    room.skillCooldown.clear();
    room.ultCooldown.clear();
    room.takenItems = new Set();
    room.charges = new Set();
    const seed = Date.now() % 100000;
    broadcast(room, {
      type: 'start',
      seed,
      mode: room.mode,
      map: room.mapId || 1,
      race: room.race || 'score',
      goalM: speedGoalMeters(room.mapId || 1),
      durationSec: Math.round(matchMs(room) / 1000),
      roster: roster(room),
    });
    room.startedAt = Date.now();
    room.flood = 0;
    room.pendingHits = [];
    room.speedWinnerId = null;
    room.holdWinnerId = null;
    room.holdWinnerTeam = null;
    armBots(room);
    clearMatchTimer(room);
    room.matchTimer = setTimeout(() => endMatchByTime(room), matchMs(room));
  }, 1000);
}

function teamScore(room, team) {
  const members = room.seats.filter((s) => s.team === team);
  if (room.race === 'speed' || room.race === 'hold') {
    return members.reduce((best, s) => Math.max(best, resultScore(room, s)), 0);
  }
  return members.reduce((a, s) => a + s.score, 0);
}

function maybeFinishHold(room) {
  if (room.race !== 'hold' || room.phase !== 'playing') return;
  const alive = room.seats.filter((s) => !s.dead);
  if (isTeamMode(room.mode)) {
    const teams = new Set(alive.map((s) => s.team));
    if (teams.size > 1) return;
    room.holdWinnerTeam = teams.size === 1 ? [...teams][0] : null;
  } else if (alive.length > 1) {
    return;
  } else {
    room.holdWinnerId = alive[0]?.id || null;
  }
  const tenths = holdTenths(room);
  for (const s of room.seats) {
    if (!s.dead) s.score = Math.max(s.score, tenths);
    s.dead = true;
    s.alive = false;
  }
}

function maybeFinishSpeed(room) {
  if (room.race !== 'speed' || room.phase !== 'playing' || room.speedWinnerId) return;
  const goal = speedGoalMeters(room.mapId || 1);
  const arrived = room.seats
    .filter((s) => (Number(s.y) || 0) >= goal)
    .sort((a, b) => (Number(b.y) || 0) - (Number(a.y) || 0));
  if (!arrived.length) return;
  room.speedWinnerId = arrived[0].id;
  for (const s of room.seats) {
    s.dead = true;
    s.alive = false;
  }
  finishIfReady(room);
}

function finishIfReady(room) {
  if (room.phase !== 'playing') return;
  if (!room.seats.every((s) => s.dead)) return;
  room.phase = 'done';
  clearMatchTimer(room);
  const winnerSeat = room.speedWinnerId
    ? room.seats.find((s) => s.id === room.speedWinnerId)
    : room.holdWinnerId
      ? room.seats.find((s) => s.id === room.holdWinnerId)
      : null;
  if (isTeamMode(room.mode)) {
    const a = teamScore(room, 0);
    const b = teamScore(room, 1);
    for (const s of room.seats) {
      const my = s.team === 0 ? a : b;
      const opp = s.team === 0 ? b : a;
      let outcome = my === opp ? 'draw' : my > opp ? 'win' : 'lose';
      if (room.race === 'speed' && winnerSeat) {
        outcome = s.team === winnerSeat.team ? 'win' : 'lose';
      }
      if (room.race === 'hold' && room.holdWinnerTeam != null) {
        outcome = s.team === room.holdWinnerTeam ? 'win' : 'lose';
      }
      send(s.ws, {
        type: 'result',
        outcome,
        mode: room.mode,
        race: room.race || 'score',
        yourScore: resultScore(room, s),
        peerScore: opp,
        teamScore: my,
        oppTeamScore: opp,
        peerName: `팀${s.team === 0 ? 'B' : 'A'}`,
        roster: roster(room),
      });
    }
    return;
  }
  if (room.mode === 'ffa') {
    const ranked = [...room.seats].sort((x, y) => rankValue(room, y) - rankValue(room, x));
    const standings = ranked.map((s) => ({
      id: s.id,
      name: s.name,
      score: resultScore(room, s),
      char: s.char || 'frog',
    }));
    const topScore = ranked[0] ? rankValue(room, ranked[0]) : 0;
    for (const s of room.seats) {
      const mine = rankValue(room, s);
      const rank = ranked.filter((o) => rankValue(room, o) > mine).length + 1;
      const isTop = mine === topScore;
      const tiedTop = ranked.filter((o) => rankValue(room, o) === topScore).length > 1;
      let outcome = isTop ? (tiedTop ? 'draw' : 'win') : 'lose';
      if ((room.race === 'speed' || room.race === 'hold') && winnerSeat) {
        outcome = s.id === winnerSeat.id ? 'win' : 'lose';
      }
      const best = ranked.find((o) => o.id !== s.id);
      send(s.ws, {
        type: 'result',
        outcome,
        mode: 'ffa',
        race: room.race || 'score',
        yourScore: resultScore(room, s),
        peerScore: best ? resultScore(room, best) : 0,
        peerName: best ? best.name : '상대',
        rank: (room.race === 'speed' || room.race === 'hold') && winnerSeat ? (s.id === winnerSeat.id ? 1 : rank) : rank,
        total: ranked.length,
        standings,
        roster: roster(room),
      });
    }
    return;
  }
  // 1v1
  const [a, b] = room.seats;
  if (!a || !b) return;
  const aVal = rankValue(room, a);
  const bVal = rankValue(room, b);
  let aOut = aVal === bVal ? 'draw' : aVal > bVal ? 'win' : 'lose';
  let bOut = aVal === bVal ? 'draw' : bVal > aVal ? 'win' : 'lose';
  if ((room.race === 'speed' || room.race === 'hold') && winnerSeat) {
    aOut = winnerSeat.id === a.id ? 'win' : 'lose';
    bOut = winnerSeat.id === b.id ? 'win' : 'lose';
  }
  send(a.ws, {
    type: 'result',
    outcome: aOut,
    mode: '1v1',
    race: room.race || 'score',
    yourScore: resultScore(room, a),
    peerScore: resultScore(room, b),
    peerName: b.name,
    roster: roster(room),
  });
  send(b.ws, {
    type: 'result',
    outcome: bOut,
    mode: '1v1',
    race: room.race || 'score',
    yourScore: resultScore(room, b),
    peerScore: resultScore(room, a),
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
  const keepPlaying =
    room.phase === 'playing' &&
    ((room.mode === 'ffa' && room.seats.length >= 1) ||
      (room.mode === '4v4' &&
        room.seats.some((s) => s.team === 0) &&
        room.seats.some((s) => s.team === 1)));
  broadcast(room, {
    type: 'peer_left',
    peer: publicSeat(leaving),
    roster: roster(room),
    continuing: keepPlaying,
  });
  if (room.seats.length === 0 || room.seats.every((s) => s.bot)) {
    cleanupRoom(code);
    return;
  }
  if (keepPlaying) {
    // 8-player rooms keep running when someone drops (ffa, or 4v4 while both teams remain).
    finishIfReady(room);
    return;
  }
  if (room.phase === 'countdown' || room.phase === 'playing') {
    if (room.countdownTimer) clearInterval(room.countdownTimer);
    clearMatchTimer(room);
    room.phase = 'lobby';
    for (const s of room.seats) s.ready = false;
    broadcast(room, { type: 'lobby', ...lobbyInfo(room) });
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
      const mode = normalizeMode(msg.mode);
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
          mapId: normalizeMap(msg.map),
          race: normalizeRace(msg.race),
          botDiff: normalizeBotDiff(msg.botDiff),
          throwCooldown: new Map(),
          skillCooldown: new Map(),
          ultCooldown: new Map(),
          takenItems: new Set(),
          charges: new Set(),
          flood: 0,
          pendingHits: [],
          wantBots: false,
        };
        rooms.set(code, room);
      } else {
        if (room.phase !== 'lobby') {
          if (room.countdownTimer) clearInterval(room.countdownTimer);
          clearMatchTimer(room);
          room.phase = 'lobby';
          room.seats = room.seats.filter((s) => s.bot || s.ws.readyState === 1);
          for (const s of room.seats) s.ready = Boolean(s.bot);
        }
        room.mode = mode;
        if (msg.botDiff) room.botDiff = normalizeBotDiff(msg.botDiff);
        room.createdAt = Date.now();
        if (room.seats.length >= maxSeats(mode) && !dropOneBot(room)) {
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
        y: 1.5,
        alive: true,
        dead: false,
        team: assignTeam(room),
        char: ALLOWED_CHARS.has(msg.char) ? msg.char : 'frog',
      };
      room.seats.push(seat);
      for (const o of room.seats) {
        if (isDupeChar(room, o)) o.ready = false;
      }
      ws.roomCode = code;
      ws.seatId = seat.id;
      if (msg.bots) fillBots(room);
      send(ws, {
        type: 'created',
        room: code,
        mode: room.mode,
        map: room.mapId || 1,
        race: room.race || 'score',
        bots: Boolean(room.wantBots),
        botDiff: normalizeBotDiff(room.botDiff),
        you: publicSeat(seat),
        roster: roster(room),
      });
      broadcast(room, { type: 'roster', ...lobbyInfo(room) }, seat.id);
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
          mode: normalizeMode(msg.mode),
          seats: [],
          phase: 'lobby',
          createdAt: Date.now(),
          mapId: normalizeMap(msg.map),
          race: normalizeRace(msg.race),
          botDiff: normalizeBotDiff(msg.botDiff),
          throwCooldown: new Map(),
          skillCooldown: new Map(),
          ultCooldown: new Map(),
          takenItems: new Set(),
          charges: new Set(),
          flood: 0,
          pendingHits: [],
          wantBots: false,
        };
        rooms.set(code, room);
      }
      if (room.phase !== 'lobby') {
        send(ws, { type: 'error', message: '이미 시작된 방이에요' });
        return;
      }
      if (room.seats.length >= maxSeats(room.mode) && !dropOneBot(room)) {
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
        y: 1.5,
        alive: true,
        dead: false,
        team: assignTeam(room),
        char: ALLOWED_CHARS.has(msg.char) ? msg.char : 'frog',
      };
      room.seats.push(seat);
      for (const o of room.seats) {
        if (isDupeChar(room, o)) o.ready = false;
      }
      ws.roomCode = code;
      ws.seatId = seat.id;
      send(ws, {
        type: 'joined',
        room: code,
        mode: room.mode,
        map: room.mapId || 1,
        race: room.race || 'score',
        bots: Boolean(room.wantBots),
        botDiff: normalizeBotDiff(room.botDiff),
        you: publicSeat(seat),
        roster: roster(room),
      });
      broadcast(room, { type: 'roster', ...lobbyInfo(room) }, seat.id);
      return;
    }

    if (type === 'set_mode') {
      const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
      if (!room || room.phase !== 'lobby') return;
      const mode = normalizeMode(msg.mode);
      if (room.wantBots) room.seats = room.seats.filter((s) => !s.bot);
      if (room.seats.length > maxSeats(mode)) {
        send(ws, { type: 'error', message: '인원이 많아서 이 모드로 바꿀 수 없어요' });
        return;
      }
      room.mode = mode;
      // rebalance teams
      room.seats.forEach((s, i) => {
        s.team = mode === 'ffa' ? 0 : i % 2 === 0 ? 0 : 1;
        s.ready = false;
      });
      if (room.wantBots) fillBots(room);
      broadcast(room, { type: 'roster', ...lobbyInfo(room) });
      return;
    }

    if (type === 'fill_bots') {
      const fillRoom = ws.roomCode ? rooms.get(ws.roomCode) : null;
      if (!fillRoom || fillRoom.phase !== 'lobby') return;
      if (msg.botDiff) fillRoom.botDiff = normalizeBotDiff(msg.botDiff);
      fillBots(fillRoom);
      broadcast(fillRoom, { type: 'roster', ...lobbyInfo(fillRoom) });
      return;
    }

    if (type === 'set_bot_diff') {
      const diffRoom = ws.roomCode ? rooms.get(ws.roomCode) : null;
      if (!diffRoom || diffRoom.phase !== 'lobby') return;
      diffRoom.botDiff = normalizeBotDiff(msg.botDiff);
      for (const s of diffRoom.seats) s.ready = Boolean(s.bot);
      broadcast(diffRoom, { type: 'roster', ...lobbyInfo(diffRoom) });
      return;
    }

    const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
    if (!room) return;
    const seat = findSeat(room, ws.seatId);
    if (!seat) return;

    if (type === 'set_char') {
      if (room.phase !== 'lobby') return;
      if (!ALLOWED_CHARS.has(msg.char)) return;
      seat.char = msg.char;
      // a character change un-readies everyone involved in a conflict
      seat.ready = false;
      for (const o of room.seats) {
        if (isDupeChar(room, o)) o.ready = false;
      }
      if (room.wantBots) syncBotChars(room);
      broadcast(room, { type: 'roster', ...lobbyInfo(room) });
      send(ws, { type: 'ready_ok', ready: false });
      return;
    }

    if (type === 'set_team') {
      if (room.phase !== 'lobby' || room.mode === 'ffa') return;
      const team = msg.team === 1 ? 1 : 0;
      if (seat.team === team) return;
      const taken = room.seats.filter((s) => s.team === team).length;
      if (taken >= teamCap(room.mode)) {
        const swap = room.seats.find((s) => s.bot && s.team === team);
        if (!swap) {
          send(ws, { type: 'error', message: '그 팀은 자리가 없어요' });
          return;
        }
        swap.team = seat.team;
        swap.ready = true;
      }
      seat.team = team;
      seat.ready = false;
      broadcast(room, { type: 'roster', ...lobbyInfo(room) });
      send(ws, { type: 'ready_ok', ready: false });
      return;
    }

    if (type === 'set_map') {
      if (room.phase !== 'lobby') return;
      room.mapId = normalizeMap(msg.map);
      for (const s of room.seats) s.ready = Boolean(s.bot);
      broadcast(room, { type: 'roster', ...lobbyInfo(room) });
      return;
    }

    if (type === 'set_race') {
      if (room.phase !== 'lobby') return;
      room.race = normalizeRace(msg.race);
      for (const s of room.seats) s.ready = Boolean(s.bot);
      broadcast(room, { type: 'roster', ...lobbyInfo(room) });
      return;
    }

    if (type === 'ready') {
      const wantReady = Boolean(msg.ready !== false);
      if (wantReady && isDupeChar(room, seat)) {
        seat.ready = false;
        send(ws, { type: 'error', message: '다른 선수와 캐릭터가 겹쳐요. 캐릭터를 바꿔주세요' });
        send(ws, { type: 'ready_ok', ready: false });
        return;
      }
      seat.ready = wantReady;
      broadcast(room, { type: 'roster', ...lobbyInfo(room) });
      send(ws, { type: 'ready_ok', ready: seat.ready });
      tryStart(room);
      return;
    }

    if (type === 'state' && room.phase === 'playing') {
      seat.score =
        room.race === 'hold'
          ? Math.max(seat.score, holdTenths(room))
          : Math.max(0, Math.floor(Number(msg.score) || 0));
      seat.liveY = Number(msg.y) || 0;
      seat.x = Number(msg.x) || 0;
      seat.y = Math.max(Number(seat.y) || 0, Number(msg.y) || 0);
      seat.alive = msg.alive !== false;
      maybeFinishSpeed(room);
      if (room.phase !== 'playing') return;
      broadcast(
        room,
        {
          type: 'peer_state',
          id: seat.id,
          name: seat.name,
          team: seat.team,
          char: seat.char || 'frog',
          x: Number(msg.x) || 0,
          y: Number(msg.y) || 0,
          rotZ: Number(msg.rotZ) || 0,
          side: msg.side >= 0 ? 1 : -1,
          mode: msg.mode || 'attached',
          score: seat.score,
          alive: seat.alive,
          charge: room.charges.has(seat.id),
        },
        seat.id
      );
      return;
    }

    if (type === 'pickup' && room.phase === 'playing') {
      const itemId = String(msg.itemId || '').slice(0, 24);
      const kind = String(msg.kind || '');
      if (!itemId) return;
      if (room.takenItems.has(itemId)) {
        send(ws, { type: 'pickup_denied', itemId });
        return;
      }
      room.takenItems.add(itemId);
      if (kind === 'charge') room.charges.add(seat.id);
      broadcast(room, {
        type: 'item_taken',
        itemId,
        kind,
        byId: seat.id,
        byName: seat.name,
      });
      if (kind === 'drain') {
        room.flood = (room.flood || 0) - 2.6;
        broadcast(room, { type: 'water_shift', delta: -2.6 });
      }
      return;
    }

    if (type === 'water' && room.phase === 'playing') {
      const delta = Math.max(-4, Math.min(4, Number(msg.delta) || 0));
      if (delta) {
        room.flood = (room.flood || 0) + delta;
        broadcast(room, { type: 'water_shift', delta }, seat.id);
      }
      return;
    }

    if (type === 'throw' && room.phase === 'playing' && allowsThrow(room.mode)) {
      const now = Date.now();
      const last = room.throwCooldown.get(seat.id) || 0;
      if (now - last < 5000) {
        send(ws, { type: 'throw_denied', waitMs: 5000 - (now - last) });
        return;
      }
      room.throwCooldown.set(seat.id, now);
      const empowered = room.charges.has(seat.id);
      if (empowered) room.charges.delete(seat.id);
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
        empowered,
        targetId: typeof msg.targetId === 'string' ? msg.targetId : '',
      };
      broadcast(room, payload);
      const landY = payload.startY + payload.vy * 1.15 - 0.5 * 1.55 * 1.15 * 1.15;
      room.pendingHits = room.pendingHits || [];
      room.pendingHits.push({
        fromId: seat.id,
        targetId: payload.targetId,
        y: landY,
        empowered,
        at: Date.now() + 1430,
      });
      return;
    }

    // Character skills double as attacks: relay to everyone else, clients decide who is an enemy in range.
    if (type === 'skill' && room.phase === 'playing') {
      const now = Date.now();
      const last = room.skillCooldown.get(seat.id) || 0;
      if (now - last < 3000) return; // anti-spam (client skills have their own, longer cooldowns)
      room.skillCooldown.set(seat.id, now);
      const char = ALLOWED_CHARS.has(msg.char) ? msg.char : seat.char || 'frog';
      const empowered = room.charges.has(seat.id);
      if (empowered) room.charges.delete(seat.id);
      const skillTarget = pickSkillTarget(room, seat, typeof msg.targetId === 'string' ? msg.targetId : '', 9);
      broadcast(
        room,
        {
          type: 'skill_attack',
          fromId: seat.id,
          fromName: seat.name,
          fromTeam: seat.team,
          char,
          empowered,
          targetId: skillTarget?.id || '',
        },
        seat.id
      );
      const flood = char === 'ducky' ? 1.1 : char === 'chick' ? 0.9 : 0;
      if (flood) {
        const delta = empowered ? flood * 1.35 : flood;
        room.flood = (room.flood || 0) + delta;
        broadcast(room, { type: 'water_shift', delta });
      }
      if (skillTarget?.bot) applyAttackToBots(room, seat, 9, 1.8, 0.45, empowered, '스킬', skillTarget.id);
      return;
    }

    // Ultimate: screen-wide attack on enemies (clients decide who is an enemy in range)
    if (type === 'ultimate' && room.phase === 'playing') {
      const now = Date.now();
      const last = room.ultCooldown.get(seat.id) || 0;
      if (now - last < 8000) return; // anti-spam: client needs a full gauge anyway
      room.ultCooldown.set(seat.id, now);
      const empowered = room.charges.has(seat.id);
      if (empowered) room.charges.delete(seat.id);
      broadcast(
        room,
        {
          type: 'ultimate_attack',
          fromId: seat.id,
          fromName: seat.name,
          fromTeam: seat.team,
          char: ALLOWED_CHARS.has(msg.char) ? msg.char : seat.char || 'frog',
          empowered,
        },
        seat.id
      );
      applyAttackToBots(room, seat, 12, 3, 1.2, empowered, '궁극기');
      return;
    }

    if (type === 'dead' && room.phase === 'playing') {
      seat.dead = true;
      seat.alive = false;
      seat.score =
        room.race === 'hold'
          ? Math.max(seat.score, holdTenths(room))
          : Math.max(seat.score, Math.floor(Number(msg.score) || 0));
      broadcast(room, {
        type: 'peer_dead',
        id: seat.id,
        score: seat.score,
        peer: publicSeat(seat),
        roster: roster(room),
      });
      maybeFinishHold(room);
      finishIfReady(room);
    }
  });

  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

setInterval(tickRooms, 50);

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.createdAt > ROOM_TTL_MS) cleanupRoom(code);
  }
}, 60_000);

server.listen(PORT, HOST, () => {
  console.log(`live-duel listening on http://${HOST}:${PORT}/api/live-duel`);
});
