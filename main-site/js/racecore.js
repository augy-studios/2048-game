// The rules of a network race, with no page and no network attached, so they
// can be tested alone. js/race.js drives them.
//
// A race is two to four boards on one seed. The host's device runs every
// board with js/engine.js, the same rules the API replays games with: a guest
// sends the direction it wants, and the host plays it if it moves anything.
// This file holds the host's side of that, and the checks every message from
// another device goes through before it is believed.

import { validPlayerId } from "./player-id.js";
import { DIRECTIONS, MARK_EVERY, WIN_TILE, canMove, move, newGame, topTile } from "./engine.js";

export const MAX_PLAYERS = 4;
export const NAME_MAX = 20;

// The least time between two moves on one board. The server refuses any
// stretch of 50 moves that took under 5 seconds (MAX_MOVES_PER_SECOND), and a
// finger on a screen never gets near it, but several inputs can arrive
// together after a wifi stall. They wait their turn here instead of costing a
// ranked game, and 110 ms keeps 50 moves safely past the 5 second line.
export const MOVE_GAP_MS = 110;
export const QUEUE_MAX = 6;

/* ---- cleaning what other devices send ---- */

// Text from another device: no control characters, at most `max` of the rest.
export function cleanName(value, fallback = "") {
  const text = String(value ?? "")
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NAME_MAX)
    .trim();
  return text || fallback;
}

// The stable id a guest keeps in its storage, so a reload keeps its seat.
export function cleanCid(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,40}$/.test(value) ? value : "";
}

const int = (v, lo, hi, fallback = lo) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);

// A tile is empty, or a power of two from 2 up to the biggest a board can hold.
const tileOK = (v) => v === 0 || (Number.isInteger(v) && v >= 2 && v <= 1 << 17 && (v & (v - 1)) === 0);

function cleanBoard(board) {
  if (!Array.isArray(board) || board.length !== 16 || !board.every(tileOK)) return null;
  return board.slice();
}

const cleanDir = (d) => (typeof d === "string" && DIRECTIONS.includes(d) ? d : null);

// What the host believes a guest said, or null. Anything not on this list is
// ignored by the caller, never thrown on.
export function cleanGuestMessage(m) {
  if (!m || typeof m !== "object" || typeof m.type !== "string") return null;
  switch (m.type) {
    case "hello":
      return { type: "hello", v: int(m.v, 0, 1000, -1), pid: validPlayerId(m.pid) };
    case "input": {
      const dir = cleanDir(m.dir);
      return dir ? { type: "input", r: int(m.r, 0, 1e6, -1), dir } : null;
    }
    case "stop":
    case "ready":
      return { type: m.type, r: int(m.r, 0, 1e6, -1) };
    case "chat":
      // Raw text; the host cleans it (js/chathost.js).
      return typeof m.text === "string" ? { type: "chat", text: m.text.slice(0, 1000) } : null;
    case "ping":
    case "bye":
    case "want-final":
      return { type: m.type };
    default:
      return null;
  }
}

const SEED = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// A snapshot from the host, checked before anything is drawn.
export function cleanSnapshot(m) {
  if (!m || m.type !== "state") return null;
  if (m.phase !== "lobby" && m.phase !== "starting" && m.phase !== "game" && m.phase !== "over") return null;
  if (!Array.isArray(m.seats) || m.seats.length < 1 || m.seats.length > MAX_PLAYERS) return null;

  const seats = [];
  for (const [i, s] of m.seats.entries()) {
    const board = s?.board === undefined ? new Array(16).fill(0) : cleanBoard(s.board);
    if (!board) return null;
    seats.push({
      index: i,
      // A stable id for the seat, for muting; the seat's place can change.
      sid: int(s.sid, 0, 1e6, i),
      name: cleanName(s.name, `Player ${i + 1}`),
      connected: s.connected === true,
      score: int(s.score, 0, 1e9, 0),
      top: int(s.top, 0, 1 << 17, 0),
      moves: int(s.moves, 0, 1e6, 0),
      over: s.over === true,
      stopped: s.stopped === true,
      d: cleanDir(s.d),
      board,
    });
  }
  return {
    phase: m.phase,
    r: int(m.r, 0, 1e6, 0),
    t: int(m.t, 0, 2 ** 53, 0),
    you: int(m.you, 0, seats.length - 1, 0),
    raceId: typeof m.raceId === "string" && UUID.test(m.raceId) ? m.raceId : null,
    // Only once the race is over.
    seed: m.phase === "over" && typeof m.seed === "string" && SEED.test(m.seed) ? m.seed : null,
    seats,
  };
}

// The guest's own finished game, sent once when the race ends.
export function cleanFinal(m) {
  if (!m || m.type !== "final" || !SEED.test(m.seed ?? "")) return null;
  if (typeof m.log !== "string" || m.log.length > 200000 || !/^[UDLR]*$/.test(m.log)) return null;
  if (!Array.isArray(m.marks) || m.marks.length > 4000 || !m.marks.every((x) => Number.isInteger(x) && x >= 0 && x <= 7 * 864e5)) return null;
  return {
    r: int(m.r, 0, 1e6, 0),
    seed: m.seed,
    log: m.log,
    marks: m.marks.slice(),
    score: int(m.score, 0, 1e9, 0),
    top: int(m.top, 0, 1 << 17, 0),
    ranked: m.ranked === true,
  };
}

/* ---- the host's boards ---- */

// One board per player, every one on the same seed. `startedAt` is the host's
// clock when play began; marks and move times are measured from it.
export function createRace(seed, count, startedAt = 0) {
  return {
    seed: String(seed),
    startedAt,
    boards: Array.from({ length: count }, () => ({
      game: newGame(seed),
      marks: [],
      over: false,
      stopped: false,
      endedAt: null,
      lastMoveAt: -Infinity,
      lastDir: null,
      queue: [],
    })),
  };
}

// Whether a game ended by itself or by choice can be ranked: the server's
// "ended game" rule (api/_lib/check.js). Stopping with moves left, below
// 2048, would be refused as unfinished, so that game stays unranked.
export const rankable = (board) => !canMove(board.game.board) || topTile(board.game.board) >= WIN_TILE;

function end(board, t, stopped) {
  board.over = true;
  board.stopped = stopped;
  board.endedAt = t;
  board.queue.length = 0;
}

// Plays one move on a board at game time `t`. False when nothing moved.
export function playMove(board, dir, t) {
  if (board.over) return false;
  if (!move(board.game, dir)) return false;
  board.lastDir = dir;
  board.lastMoveAt = t;
  // The same pace marks the page notes in a solo game.
  if (board.game.moves.length % MARK_EVERY === 0) board.marks.push(t);
  if (!canMove(board.game.board)) end(board, t, false);
  return true;
}

// Queues a direction for a board. Dropped when the queue is full: someone
// mashing a key gets the first few.
export function enqueue(board, dir) {
  if (board.over || !DIRECTIONS.includes(dir) || board.queue.length >= QUEUE_MAX) return false;
  board.queue.push(dir);
  return true;
}

// Plays queued directions, at most one per board per MOVE_GAP_MS, skipping
// any that would move nothing. Returns whether any board changed.
export function drain(race, now) {
  const t = now - race.startedAt;
  let changed = false;
  for (const board of race.boards) {
    if (board.over || t - board.lastMoveAt < MOVE_GAP_MS) continue;
    while (board.queue.length) {
      if (playMove(board, board.queue.shift(), t)) {
        changed = true;
        break;
      }
    }
  }
  return changed;
}

// A player ends their own game early.
export function stop(board, t) {
  if (board.over) return false;
  end(board, t, true);
  return true;
}

// What everybody may see of a board: never the seed or the moves.
export function viewOf(board) {
  return {
    score: board.game.score,
    top: topTile(board.game.board),
    moves: board.game.moves.length,
    over: board.over,
    stopped: board.stopped,
    d: board.lastDir,
    board: board.game.board.slice(),
  };
}

// Best first: highest score, then the higher tile, then fewer moves, then
// whoever sat down first. Works on views (or any {score, top, moves}).
export function standings(views) {
  return views
    .map((v, index) => ({ ...v, index }))
    .sort((a, b) => b.score - a.score || b.top - a.top || a.moves - b.moves || a.index - b.index);
}

// The standing of each place, with equal scores sharing one: [1, 2, 2, 4].
export function places(sorted) {
  const out = [];
  sorted.forEach((v, i) => out.push(i > 0 && v.score === sorted[i - 1].score ? out[i - 1] : i + 1));
  return out;
}
