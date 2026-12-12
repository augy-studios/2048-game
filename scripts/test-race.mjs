#!/usr/bin/env node
// Tests for network races, with no browser and no database:
//
//   node scripts/test-race.mjs
//
// 1. js/racecore.js: boards on one seed, the pace gap, ending a game, what
//    messages from other devices are believed.
// 2. api/game/new.js: opening and joining a race against an in-memory stand
//    in for Supabase: the seed never goes to a guest, four players at most,
//    ten minutes to join; then a guest's game finishing through
//    api/game/finish.js like any other.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.SUPABASE_URL = "https://db.test";
process.env.SUPABASE_SERVICE_KEY = "test-key";

const engine = await import("../main-site/js/engine.js");
const core = await import("../main-site/js/racecore.js");
const { check } = await import("../main-site/api/_lib/check.js");

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n  ${err.message}`);
    process.exitCode = 1;
  }
};

/* ---- racecore ---- */

// Plays every board on `race` to the end, one move per MOVE_GAP_MS, with the
// directions a stuck player would try. Returns the clock at the end.
function playToEnd(race, clock = 1000) {
  race.startedAt = clock;
  const order = ["D", "L", "R", "U"];
  let now = clock;
  for (let guard = 0; guard < 200000 && race.boards.some((b) => !b.over); guard++) {
    now += core.MOVE_GAP_MS;
    race.boards.forEach((b, i) => {
      for (const d of order.slice(i % 2)) core.enqueue(b, d);
    });
    core.drain(race, now);
    race.boards.forEach((b) => (b.queue.length = 0));
  }
  return now - clock;
}

await test("every board starts the same and plays on its own", () => {
  const race = core.createRace("shared", 3);
  const [a, b, c] = race.boards;
  assert.deepEqual(a.game.board, b.game.board);
  assert.deepEqual(b.game.board, c.game.board);
  assert.ok(core.enqueue(a, engine.DIRECTIONS.find((d) => engine.slide(a.game.board, d))) && core.drain(race, 1000));
  assert.notDeepEqual(a.game.board, b.game.board);
  assert.equal(b.game.moves, "");
});

await test("a board takes one move per gap, and skips what moves nothing", () => {
  const race = core.createRace("gap", 1);
  const [b] = race.boards;
  // A direction that moves something on this board, queued three times.
  const dir = engine.DIRECTIONS.find((d) => engine.slide(b.game.board, d));
  for (let i = 0; i < 3; i++) core.enqueue(b, dir);
  assert.ok(core.drain(race, 1000));
  const first = b.game.moves.length;
  assert.equal(first, 1);
  assert.ok(!core.drain(race, 1000 + core.MOVE_GAP_MS - 1), "inside the gap");
  assert.equal(b.game.moves.length, 1);
  // The queue fills up to a limit and then drops the rest.
  const q = core.createRace("q", 1).boards[0];
  const accepted = Array.from({ length: 20 }, () => core.enqueue(q, "U")).filter(Boolean).length;
  assert.equal(accepted, core.QUEUE_MAX);
  assert.ok(!core.enqueue(q, "X"));
});

await test("a finished board passes the server's check, pace marks included", () => {
  const seed = "race-check";
  const race = core.createRace(seed, 2);
  const ms = playToEnd(race);
  for (const board of race.boards) {
    assert.ok(board.over && !board.stopped);
    assert.ok(core.rankable(board));
    const claim = { score: board.game.score, top_tile: engine.topTile(board.game.board), log: board.game.moves, marks: board.marks };
    const result = check(seed, claim, ms + 5000);
    assert.equal(result.reason, undefined, `refused: ${result.reason}`);
  }
});

await test("stopping early below 2048 cannot be ranked, and the server agrees", () => {
  const seed = "race-stop";
  const race = core.createRace(seed, 1);
  const [b] = race.boards;
  race.startedAt = 0;
  core.enqueue(b, engine.DIRECTIONS.find((d) => engine.slide(b.game.board, d)));
  core.drain(race, 500);
  assert.ok(core.stop(b, 600) && b.over && b.stopped);
  assert.ok(!core.stop(b, 700), "already over");
  assert.ok(!core.rankable(b));
  const claim = { score: b.game.score, top_tile: engine.topTile(b.game.board), log: b.game.moves, marks: b.marks };
  assert.equal(check(seed, claim, 60000).reason, "unfinished");
  assert.ok(!core.drain(race, 5000), "an ended board takes no more moves");
});

await test("what a snapshot may hold", () => {
  const board = new Array(16).fill(0);
  board[0] = 2;
  const good = { type: "state", phase: "game", r: 1, t: 5, you: 1, raceId: randomUUID(), seats: [{ name: "A", connected: true, board }, { name: "B", board }] };
  const s = core.cleanSnapshot(good);
  assert.equal(s.seats.length, 2);
  assert.equal(s.seed, null, "no seed before the race is over");
  assert.equal(core.cleanSnapshot({ ...good, phase: "over", seed: "abc" }).seed, "abc");
  assert.equal(core.cleanSnapshot({ ...good, phase: "game", seed: "abc" }).seed, null);
  assert.equal(core.cleanSnapshot({ ...good, phase: "nope" }), null);
  assert.equal(core.cleanSnapshot({ ...good, seats: [] }), null);
  assert.equal(core.cleanSnapshot({ ...good, seats: new Array(5).fill({ name: "x", board }) }), null);
  const bad = board.slice();
  bad[3] = 3;
  assert.equal(core.cleanSnapshot({ ...good, seats: [{ name: "x", board: bad }] }), null);
  assert.equal(core.cleanSnapshot({ ...good, seats: [{ name: "x", board: board.slice(1) }] }), null);
  assert.equal(core.cleanSnapshot({ ...good, you: 99 }).you, 0);
  assert.equal(core.cleanSnapshot({ ...good, raceId: "../x" }).raceId, null);
  assert.equal(core.cleanSnapshot({ ...good, seats: [{ name: "<b>\u0007x\n" + "y".repeat(50), board }] }).seats[0].name.length <= core.NAME_MAX, true);
});

await test("what the host believes a guest said", () => {
  assert.deepEqual(core.cleanGuestMessage({ type: "input", r: 2, dir: "U" }), { type: "input", r: 2, dir: "U" });
  assert.equal(core.cleanGuestMessage({ type: "input", r: 2, dir: "X" }), null);
  assert.equal(core.cleanGuestMessage({ type: "input", dir: ["U"] }), null);
  assert.equal(core.cleanGuestMessage({ type: "eval", code: "1" }), null);
  assert.equal(core.cleanGuestMessage("input"), null);
  assert.equal(core.cleanGuestMessage({ type: "stop", r: -5 }).r, -1);
  assert.equal(core.cleanCid("short"), "");
  assert.equal(core.cleanCid("x".repeat(41)), "");
  assert.equal(core.cleanCid("abcDEF12-_"), "abcDEF12-_");
});

await test("a guest's final result is checked before it is believed", () => {
  const f = { type: "final", r: 1, seed: "s", log: "UDLR", marks: [], score: 4, top: 4, ranked: true };
  assert.ok(core.cleanFinal(f));
  assert.equal(core.cleanFinal({ ...f, log: "UDLX" }), null);
  assert.equal(core.cleanFinal({ ...f, seed: "a b" }), null);
  assert.equal(core.cleanFinal({ ...f, marks: ["1"] }), null);
});

await test("standings: score, then tile, then fewer moves, ties share a place", () => {
  const sorted = core.standings([
    { score: 100, top: 16, moves: 30 },
    { score: 300, top: 32, moves: 50 },
    { score: 100, top: 16, moves: 20 },
    { score: 100, top: 8, moves: 10 },
  ]);
  assert.deepEqual(sorted.map((v) => v.index), [1, 2, 0, 3]);
  assert.deepEqual(core.places([{ score: 9 }, { score: 5 }, { score: 5 }, { score: 1 }]), [1, 2, 2, 4]);
});

/* ---- the API, against a stand in for Supabase ---- */

const rows = [];
let clock = Date.now();

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const path = u.pathname.replace("/rest/v1/", "");
  const q = (name) => u.searchParams.get(name)?.replace(/^(eq|is)\./, "");
  const reply = (data, status = 200) => new Response(data === null ? "" : JSON.stringify(data), { status });
  const method = init.method ?? "GET";

  if (path.startsWith("rpc/")) return reply(null);
  assert.equal(path, "uwu2048_games");

  if (method === "POST") {
    const row = { id: randomUUID(), started_at: new Date(clock).toISOString(), finished_at: null, race_id: null, ...JSON.parse(init.body) };
    rows.push(row);
    return reply([row]);
  }
  if (method === "DELETE") {
    const at = rows.findIndex((r) => r.id === q("id"));
    if (at >= 0) rows.splice(at, 1);
    return reply(null);
  }
  const hit = rows.filter((r) => (q("race_id") ? r.race_id === q("race_id") : q("id") ? r.id === q("id") : true));
  if (method === "PATCH") {
    const open = hit.filter((r) => u.searchParams.get("finished_at") !== "is.null" || !r.finished_at);
    open.forEach((r) => Object.assign(r, JSON.parse(init.body)));
    return reply(open);
  }
  return reply(hit.slice(0, Number(q("limit")) || 100));
};

const { default: newGame } = await import("../main-site/api/game/new.js");
const { default: finish } = await import("../main-site/api/game/finish.js");

async function call(handler, body) {
  let out = { status: 200 };
  const res = {
    headersSent: false,
    setHeader() {},
    status(code) {
      out.status = code;
      return this;
    },
    json(data) {
      out.body = data;
      this.headersSent = true;
      return this;
    },
  };
  await handler({ method: "POST", body }, res);
  return out;
}

const key = (n) => `client-key-number-${n}-xxxxxxxx`;
const start = (n, extra = {}) => call(newGame, { client_key: key(n), rules: engine.RULES_VERSION, ...extra });

await test("a solo game is as it was", async () => {
  const r = await start(0);
  assert.equal(r.status, 200);
  assert.ok(r.body.seed && r.body.game_id);
  assert.equal(r.body.race_id, undefined);
  assert.equal(rows.at(-1).race_id, null);
});

let raceId;
let seed;
await test("a host opens a race and gets the seed", async () => {
  const r = await start(1, { race: true });
  assert.equal(r.status, 200);
  assert.match(r.body.race_id, /^[0-9a-f-]{36}$/);
  assert.ok(r.body.seed);
  raceId = r.body.race_id;
  seed = r.body.seed;
});

await test("a guest gets a game of its own on the same seed, and never hears it", async () => {
  const r = await start(2, { race_id: raceId });
  assert.equal(r.status, 200);
  assert.equal(r.body.seed, undefined);
  assert.equal(JSON.stringify(r.body).includes(seed), false);
  const row = rows.find((x) => x.id === r.body.game_id);
  assert.equal(row.seed, seed);
  assert.equal(row.client_key, key(2));
  assert.equal(row.race_id, raceId);
  // The same page asking again is given the same game, not a second seat.
  const again = await start(2, { race_id: raceId });
  assert.equal(again.body.game_id, r.body.game_id);
  assert.equal(rows.filter((x) => x.race_id === raceId).length, 2);
});

await test("a race holds four players, no more", async () => {
  assert.equal((await start(3, { race_id: raceId })).status, 200);
  assert.equal((await start(4, { race_id: raceId })).status, 200);
  const full = await start(5, { race_id: raceId });
  assert.equal(full.status, 409);
  assert.equal(full.body.error, "race_full");
  assert.equal(rows.filter((x) => x.race_id === raceId).length, 4);
  // A player already in it is not turned away.
  assert.equal((await start(3, { race_id: raceId })).status, 200);
});

await test("bad races are refused", async () => {
  assert.equal((await start(6, { race_id: "nope" })).body.error, "bad_race_id");
  assert.equal((await start(6, { race_id: randomUUID() })).body.error, "no_race");
  assert.equal((await start(6, { race_id: raceId, race: true })).body.error, "bad_race");
  assert.equal((await start(6, { race: "yes" })).body.error, "bad_race");
});

await test("a race can only be joined for ten minutes", async () => {
  const host = await start(7, { race: true });
  const row = rows.find((x) => x.id === host.body.game_id);
  row.started_at = new Date(clock - 11 * 60 * 1000).toISOString();
  const late = await start(8, { race_id: host.body.race_id });
  assert.equal(late.status, 410);
  assert.equal(late.body.error, "race_over");
});

await test("a guest's game finishes and is checked like any other", async () => {
  const guest = rows.find((x) => x.client_key === key(2) && x.race_id === raceId);
  const race = core.createRace(seed, 1);
  const ms = playToEnd(race);
  const [b] = race.boards;
  const claim = { rules: engine.RULES_VERSION, score: b.game.score, top_tile: engine.topTile(b.game.board), log: b.game.moves, marks: b.marks };
  // Started well before now, as a real game was by the time it ended.
  guest.started_at = new Date(clock - ms - 5000).toISOString();

  const stranger = await call(finish, { game_id: guest.id, client_key: key(3), ...claim });
  assert.equal(stranger.status, 404, "another player's game looks like no game");
  console.log("  (the next refusal is the test's own, a raised score)");
  const bad = await call(finish, { game_id: guest.id, client_key: key(2), ...claim, score: claim.score + 4 });
  assert.equal(bad.status, 422);
  const ok = await call(finish, { game_id: guest.id, client_key: key(2), ...claim });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.score, b.game.score);
  assert.equal(JSON.stringify(ok.body).includes(seed), false, "finishing does not give the seed away either");
});

console.log(process.exitCode ? "test-race: failures above" : `test-race: ${passed} tests passed`);
