#!/usr/bin/env node
/**
 * Bathroom Climb 3D — shared daily leaderboard (JSON file).
 * Bind localhost only; Caddy reverse-proxies /api/leaderboard*
 * Top-3 entries can store a compact climb replay for spectate.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.LEADERBOARD_PORT || 3847);
const HOST = process.env.LEADERBOARD_HOST || '127.0.0.1';
const DATA_DIR = process.env.LEADERBOARD_DATA || '/var/lib/bathroom-climb';
const DATA_FILE = path.join(DATA_DIR, 'leaderboard.json');
const TOP_N = 20;
const REPLAY_TOP_N = 10;
const MAX_SCORE = 500000;
const NAME_MAX = 12;
const MAX_BODY = 220_000;
const MAX_REPLAY_FRAMES = 520;

/** Daily board resets at KST midnight (00:00 Asia/Seoul). */
function todayKey(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return `${y}-${m}-${day}`;
}

function ensureStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(
      DATA_FILE,
      JSON.stringify({ dateKey: todayKey(), entries: [] }, null, 2),
      'utf8'
    );
  }
}

function readStore() {
  ensureStore();
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const key = todayKey();
    if (!parsed || parsed.dateKey !== key || !Array.isArray(parsed.entries)) {
      return { dateKey: key, entries: [] };
    }
    return { dateKey: key, entries: parsed.entries };
  } catch {
    return { dateKey: todayKey(), entries: [] };
  }
}

function writeStore(store) {
  ensureStore();
  const tmp = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
}

function sanitizeName(input) {
  const cleaned = String(input || '')
    .replace(/[\u0000-\u001f<>]/g, '')
    .trim()
    .slice(0, NAME_MAX);
  return cleaned || '익명';
}

/** Compact replay: [t,x,y,rotZ,side,modeFlag] */
function sanitizeReplay(raw) {
  if (!Array.isArray(raw) || raw.length < 4) return null;
  const out = [];
  for (let i = 0; i < raw.length && out.length < MAX_REPLAY_FRAMES; i++) {
    const row = raw[i];
    if (!Array.isArray(row) || row.length < 5) continue;
    const t = Number(row[0]);
    const x = Number(row[1]);
    const y = Number(row[2]);
    const rotZ = Number(row[3]);
    const side = Number(row[4]) >= 0 ? 1 : -1;
    const modeFlag = Number(row[5]) || 0;
    if (![t, x, y, rotZ].every(Number.isFinite)) continue;
    out.push([
      Math.round(t * 100) / 100,
      Math.round(x * 100) / 100,
      Math.round(y * 100) / 100,
      Math.round(rotZ * 100) / 100,
      side,
      modeFlag ? 1 : 0,
    ]);
  }
  return out.length >= 4 ? out : null;
}

function pruneReplaysOutsideTop(entries) {
  for (let i = 0; i < entries.length; i++) {
    if (i >= REPLAY_TOP_N && entries[i].replay) {
      delete entries[i].replay;
    }
  }
}

function publicEntry(e) {
  return {
    id: e.id,
    name: e.name,
    score: e.score,
    maxCombo: e.maxCombo,
    stageId: e.stageId,
    timeLabel: e.timeLabel,
    hasReplay: Array.isArray(e.replay) && e.replay.length >= 4,
    characterId: e.characterId || undefined,
  };
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res, status, body) {
  cors(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const recentPosts = new Map(); // clientId -> timestamp

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && (pathname === '/api/leaderboard' || pathname === '/leaderboard')) {
    const store = readStore();
    const entries = [...store.entries]
      .sort((a, b) => b.score - a.score || b.maxCombo - a.maxCombo)
      .slice(0, TOP_N)
      .map(publicEntry);
    sendJson(res, 200, {
      dateKey: store.dateKey,
      entries,
      first: entries[0] || null,
    });
    return;
  }

  // Spectate payload for a top entry
  if (
    req.method === 'GET' &&
    (pathname === '/api/leaderboard/replay' || pathname === '/leaderboard/replay')
  ) {
    const store = readStore();
    const sorted = [...store.entries].sort(
      (a, b) => b.score - a.score || b.maxCombo - a.maxCombo
    );
    const id = url.searchParams.get('id');
    const rankRaw = url.searchParams.get('rank');
    let entry = null;
    let rank = 0;
    if (id) {
      rank = sorted.findIndex((e) => e.id === id) + 1;
      entry = rank > 0 ? sorted[rank - 1] : null;
    } else if (rankRaw) {
      rank = Math.max(1, Math.min(REPLAY_TOP_N, Math.floor(Number(rankRaw) || 0)));
      entry = sorted[rank - 1] || null;
    }
    if (!entry || rank < 1 || rank > REPLAY_TOP_N) {
      sendJson(res, 404, { ok: false, error: 'replay_not_found' });
      return;
    }
    if (!Array.isArray(entry.replay) || entry.replay.length < 4) {
      sendJson(res, 404, { ok: false, error: 'no_replay' });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      dateKey: store.dateKey,
      rank,
      entry: publicEntry(entry),
      replay: entry.replay,
      characterId: entry.characterId || null,
    });
    return;
  }

  if (req.method === 'POST' && (pathname === '/api/leaderboard' || pathname === '/leaderboard')) {
    try {
      const body = await readBody(req);
      const score = Math.floor(Number(body.score) || 0);
      const maxCombo = Math.max(0, Math.floor(Number(body.maxCombo) || 0));
      const stageId = Math.max(1, Math.min(4, Math.floor(Number(body.stageId) || 1)));
      const clientId = String(body.clientId || '').slice(0, 64);
      const name = sanitizeName(body.name);
      const characterId =
        typeof body.characterId === 'string' ? body.characterId.slice(0, 24) : undefined;
      const replay = sanitizeReplay(body.replay);

      if (!Number.isFinite(score) || score < 1 || score > MAX_SCORE) {
        sendJson(res, 400, { ok: false, error: 'invalid_score' });
        return;
      }

      const now = Date.now();
      if (clientId) {
        const last = recentPosts.get(clientId) || 0;
        if (now - last < 4000) {
          sendJson(res, 429, { ok: false, error: 'too_fast' });
          return;
        }
        recentPosts.set(clientId, now);
      }

      const store = readStore();
      const timeLabel = `${String(new Date().getHours()).padStart(2, '0')}:${String(
        new Date().getMinutes()
      ).padStart(2, '0')}`;
      const entry = {
        id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
        name,
        score,
        maxCombo,
        stageId,
        timeLabel,
        clientId: clientId || undefined,
        characterId,
        ...(replay ? { replay } : {}),
      };

      // Keep best score per clientId for the day when possible
      if (clientId) {
        const idx = store.entries.findIndex((e) => e.clientId === clientId);
        if (idx >= 0) {
          if (score >= store.entries[idx].score) {
            // Preserve old replay if new post has none
            if (!entry.replay && store.entries[idx].replay) {
              entry.replay = store.entries[idx].replay;
            }
            store.entries[idx] = entry;
          }
        } else {
          store.entries.push(entry);
        }
      } else {
        store.entries.push(entry);
      }

      store.entries.sort((a, b) => b.score - a.score || b.maxCombo - a.maxCombo);
      pruneReplaysOutsideTop(store.entries);
      store.entries = store.entries.slice(0, 200);
      writeStore(store);

      const top = store.entries.slice(0, TOP_N).map(publicEntry);
      const rank = store.entries.findIndex((e) => e.id === entry.id) + 1;
      sendJson(res, 200, {
        ok: true,
        dateKey: store.dateKey,
        entry: publicEntry(entry),
        rank: rank > 0 && rank <= TOP_N ? rank : null,
        entries: top,
        first: top[0] || null,
      });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: 'bad_request', detail: String(err?.message || err) });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/health') {
    sendJson(res, 200, { ok: true, service: 'bathroom-climb-leaderboard' });
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not_found' });
});

ensureStore();
server.listen(PORT, HOST, () => {
  console.log(`leaderboard listening on http://${HOST}:${PORT}`);
  console.log(`data file: ${DATA_FILE}`);
});
