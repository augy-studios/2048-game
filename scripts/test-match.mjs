#!/usr/bin/env node
// Tests for online matches' API (api/match.js, api/_lib/skill.js), against a
// stand in for Supabase that records every rpc:
//
//   node scripts/test-match.mjs

import assert from "node:assert/strict";

process.env.SUPABASE_URL = "https://db.test";
process.env.SUPABASE_SERVICE_KEY = "test-key";

const calls = [];
let skillReply = { status: 200, body: "0.75" };
globalThis.fetch = async (url, init = {}) => {
  const name = new URL(url).pathname.replace("/rest/v1/rpc/", "");
  const args = JSON.parse(init.body);
  calls.push({ name, args });
  if (name === "uwu2048_match_skill") return new Response(skillReply.body, { status: skillReply.status });
  return new Response(JSON.stringify({ status: "waiting", ticket: "t", size: args.p_size }), { status: 200 });
};

const { default: match } = await import("../main-site/api/match.js");

let passed = 0;
const test = async (name, fn) => {
  try {
    calls.length = 0;
    await fn();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n  ${err.message}`);
    process.exitCode = 1;
  }
};

async function call(body) {
  const out = { status: 200 };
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
  await match({ method: "POST", body }, res);
  return out;
}

const base = { client_key: "client-key-number-1-xxxxxxxx", size: 2, code: "ABC234", name: "Ann", settings: { mode: "Ranked race" } };

await test("a first poll sends the server's skill, this app and the options", async () => {
  const r = await call(base);
  assert.equal(r.status, 200);
  const poll = calls.find((c) => c.name === "uwugames_match_poll").args;
  assert.equal(poll.p_app, "2048");
  assert.equal(poll.p_skill, 0.75);
  assert.equal(poll.p_size, 2);
  assert.deepEqual(poll.p_settings, { mode: "Ranked race" });
});

await test("a skill sent by the browser is ignored", async () => {
  await call({ ...base, skill: 1, p_skill: 1 });
  assert.equal(calls.find((c) => c.name === "uwugames_match_poll").args.p_skill, 0.75);
});

await test("a skill that cannot be had leaves the player unrated", async () => {
  skillReply = { status: 404, body: "{}" };
  const r = await call(base);
  assert.equal(r.status, 200);
  assert.equal(calls.find((c) => c.name === "uwugames_match_poll").args.p_skill, null);
  skillReply = { status: 200, body: "0.75" };
});

await test("a poll with a ticket does not work the skill out again", async () => {
  await call({ ...base, ticket: "6f1c2a3e-1b2c-4d5e-8f90-123456789abc" });
  assert.ok(!calls.some((c) => c.name === "uwu2048_match_skill"));
});

await test("sizes 2 to 4 are accepted, others refused", async () => {
  for (const size of [2, 3, 4]) assert.equal((await call({ ...base, size })).status, 200);
  for (const size of [1, 5, 2.5, "x", null]) assert.equal((await call({ ...base, size })).status, 400);
});

await test("bad codes, keys, tickets and actions are refused", async () => {
  assert.equal((await call({ ...base, code: "ab" })).status, 400);
  assert.equal((await call({ ...base, client_key: "short" })).status, 400);
  assert.equal((await call({ ...base, ticket: "nope" })).status, 400);
  assert.equal((await call({ ...base, action: "steal" })).status, 400);
});

await test("names and settings are cleaned", async () => {
  await call({ ...base, name: "  <b>Ann</b>\n" + "x".repeat(40), settings: { ok: "y", "bad key": 1, n: 3, o: { a: 1 }, f: NaN } });
  const poll = calls.find((c) => c.name === "uwugames_match_poll").args;
  assert.ok(!/[<>]/.test(poll.p_name) && poll.p_name.length <= 24);
  assert.deepEqual(poll.p_settings, { ok: "y", n: 3 });
});

await test("cancel leaves the queue", async () => {
  const r = await call({ action: "cancel", client_key: base.client_key, ticket: "6f1c2a3e-1b2c-4d5e-8f90-123456789abc" });
  assert.equal(r.body.status, "cancelled");
  assert.equal(calls[0].name, "uwugames_match_cancel");
});

/* ---- the client: resuming a match after a reload ---- */

const mm = await import("../main-site/js/matchmaking.js");

await test("a match is remembered for a reload, host or guest", () => {
  const detail = { role: "host", code: "ABC123", size: 3, players: [{ name: "Ann", host: true }], settings: { mode: "Ranked race" } };
  const now = 1_000_000;
  const saved = mm.readSavedMatch(mm.packMatch(detail, now), now + 60_000);
  assert.equal(saved.role, "host");
  assert.equal(saved.code, "ABC123");
  assert.equal(saved.size, 3);
  assert.deepEqual(saved.settings, { mode: "Ranked race" });
  assert.equal(mm.readSavedMatch(mm.packMatch({ ...detail, role: "guest" }, now), now).role, "guest");
});

await test("a match older than 15 minutes, or a bad record, is not resumed", () => {
  const now = 1_000_000;
  const raw = mm.packMatch({ role: "host", code: "ABC123", size: 2, players: [], settings: {} }, now);
  assert.ok(mm.readSavedMatch(raw, now + mm.RESUME_MS));
  assert.equal(mm.readSavedMatch(raw, now + mm.RESUME_MS + 1), null);
  assert.equal(mm.readSavedMatch(raw, now - 1), null);
  for (const bad of [null, "", "nope", "[]", '{"role":"host"}', '{"role":"x","code":"ABC123","at":1}', '{"role":"host","code":"abc","at":1}']) {
    assert.equal(mm.readSavedMatch(bad, 2), null);
  }
});

console.log(`test-match: ${passed} tests passed`);
