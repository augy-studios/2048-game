#!/usr/bin/env node
// Tests for live chat, with no browser and no network:
//
//   node scripts/test-chat.mjs
//
// js/chat-core.js (cleaning, rate limit), js/chathost.js (the host's relay
// decisions and the list of removed players) and what the host believes of a
// chat message (js/racecore.js).

import assert from "node:assert/strict";

const core = await import("../main-site/js/chat-core.js");
const host = await import("../main-site/js/chathost.js");
const race = await import("../main-site/js/racecore.js");

let passed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}\n  ${err.message}`);
    process.exitCode = 1;
  }
};

test("cleanChat trims, caps and drops empties", () => {
  assert.equal(core.cleanChat("  lots   of\nspace  "), "lots of space");
  assert.equal(core.cleanChat("   "), null);
  assert.equal(core.cleanChat(42), null);
  assert.equal([...core.cleanChat("x".repeat(500))].length, core.CHAT_MAX);
});

test("cleanChat masks links and bad words, and keeps plain words", () => {
  assert.equal(core.cleanChat("see https://x.y/z"), "see [link]");
  assert.ok(!/fuck/i.test(core.cleanChat("fuuuuck you")));
  assert.equal(core.cleanChat("classic assessment"), "classic assessment");
  assert.equal(core.cleanChat("GG"), "GG");
});

test("the rate limit is three in five seconds, per sender", () => {
  const r = core.makeRateLimit();
  assert.deepEqual([0, 1, 2, 3].map((i) => r.allow("a", 1000 + i)), [true, true, true, false]);
  assert.equal(r.allow("b", 1004), true);
  assert.equal(r.allow("a", 7000), true);
});

test("the host relays cleaned text, tells a fast sender to slow down, drops junk", () => {
  const h = host.createChatHost();
  assert.deepEqual(h.handle("a", "hi  there", 1000), { text: "hi there" });
  assert.equal(h.handle("a", "", 1001), null);
  assert.equal(h.handle("a", { x: 1 }, 1002), null);
  assert.deepEqual(h.handle("a", "two", 1003), { text: "two" });
  assert.deepEqual(h.handle("a", "three", 1004), { text: "three" });
  assert.deepEqual(h.handle("a", "four", 1005), { slow: true });
  assert.deepEqual(h.handle("b", "other", 1005), { text: "other" });
});

test("a removed player is refused by peer id and by client key", () => {
  const h = host.createChatHost();
  assert.equal(h.isBanned("p1", "k1"), false);
  h.ban("p1", "k1");
  assert.equal(h.isBanned("p1", null), true);
  assert.equal(h.isBanned("p2", "k1"), true);
  assert.equal(h.isBanned("p2", "k2"), false);
  assert.equal(h.isBanned(null, null), false);
});

test("a guest's chat message is believed only as text", () => {
  assert.deepEqual(race.cleanGuestMessage({ type: "chat", text: "hi", extra: 1 }), { type: "chat", text: "hi" });
  assert.equal(race.cleanGuestMessage({ type: "chat", text: 5 }), null);
  assert.equal(race.cleanGuestMessage({ type: "chat" }), null);
  assert.equal(race.cleanGuestMessage({ type: "chat", text: "x".repeat(5000) }).text.length, 1000);
});

// ---- hidden player id ----

const pidMod = await import("../main-site/js/player-id.js");
const fakeStorage = (initial) => {
  const m = new Map(initial ? [["uwugames.playerId", initial]] : []);
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m };
};
const freshModule = (n) => import(`../main-site/js/player-id.js?t=${n}`);

{
  const store = fakeStorage();
  globalThis.localStorage = store;
  const m = await freshModule("a");
  const a = m.getPlayerId();
  assert.equal(m.getPlayerId(), a);
  assert.equal(store.m.get("uwugames.playerId"), a);
  // A new page load (fresh module) reads the stored one back.
  assert.equal((await freshModule("b")).getPlayerId(), a);
  assert.ok(m.validPlayerId(a));
  passed++;
}
{
  globalThis.localStorage = fakeStorage("not valid!!");
  const m = await freshModule("c");
  const id = m.getPlayerId();
  assert.notEqual(id, "not valid!!");
  assert.ok(m.validPlayerId(id));
  assert.equal(globalThis.localStorage.m.get("uwugames.playerId"), id);
  passed++;
}
delete globalThis.localStorage;

test("validPlayerId rejects non-strings, too short, too long and bad chars", () => {
  const ok = "abcd1234-efgh";
  assert.equal(pidMod.validPlayerId(ok), ok);
  for (const bad of [null, undefined, 5, {}, [], "short", "x".repeat(65), "has space 1234", "emoji-12345678-\u{1F600}", "semi;colon-1234"]) {
    assert.equal(pidMod.validPlayerId(bad), null);
  }
});

test("a banned pid is refused even with a new peer id and client key", () => {
  const h = host.createChatHost();
  const pid = "11111111-2222-3333-4444-555555555555";
  h.ban("peer1", "key1", pid);
  assert.equal(h.isBanned("peer2", "key2", pid), true);
  assert.equal(h.isBanned("peer2", "key2", "99999999-2222-3333-4444-555555555555"), false);
  assert.equal(h.isBanned("peer2", "key2", "bad pid"), false);
  assert.equal(h.isBanned("peer2", "key2", undefined), false);
  h.ban("peer3", null, "junk");
  assert.deepEqual(h.pids(), [pid]);
});

test("bans survive a host reload on the same code, and are capped at 50", () => {
  const first = host.createChatHost();
  const pid = "11111111-2222-3333-4444-555555555555";
  first.ban("p", "k", pid);
  const saved = JSON.parse(JSON.stringify(first.pids()));
  const reloaded = host.createChatHost();
  assert.equal(reloaded.isBanned("new", "new", pid), false);
  reloaded.restorePids(saved);
  assert.equal(reloaded.isBanned("new", "new", pid), true);
  reloaded.restorePids("not a list");
  const many = host.createChatHost();
  many.restorePids(Array.from({ length: 80 }, (_, i) => `abcdefgh-${i}`));
  assert.equal(many.pids().length, 50);
});

import { readFileSync } from "node:fs";
const src = (f) => readFileSync(new URL(`../main-site/js/${f}`, import.meta.url), "utf8");

test("the hidden id is not in connect metadata, it rides the hello", () => {
  const r = src("race.js");
  assert.ok(!/metadata\??\.pid/.test(r));
  assert.ok(!/cid: clientId\(\), pid/.test(r));
  assert.match(r, /hello: \{ pid: getPlayerId\(\) \}/);
  assert.match(src("net.js"), /\.\.\.this\.helloExtra, type: "hello"/);
  assert.match(src("net.js"), /PROTOCOL_VERSION = 3;/);
});

test("a hello carries a valid pid or null", () => {
  const pid = "11111111-2222-3333-4444-555555555555";
  assert.equal(race.cleanGuestMessage({ type: "hello", v: 3, pid }).pid, pid);
  assert.equal(race.cleanGuestMessage({ type: "hello", v: 3, pid: "bad pid" }).pid, null);
  assert.equal(race.cleanGuestMessage({ type: "hello", v: 3 }).pid, null);
});

test("a banned pid in the hello is refused before a seat, under a new peer id", () => {
  const pid = "11111111-2222-3333-4444-555555555555";
  const h = host.createChatHost();
  h.ban("old-peer", "old-key", pid);
  const m = race.cleanGuestMessage({ type: "hello", v: 3, pid });
  assert.equal(h.isBanned("new-peer", "new-key", m.pid), true);
  // In race.js the ban check precedes any seat push, and the join event only
  // makes a pending link.
  const r = src("race.js");
  const hello = r.slice(r.indexOf("function pendingHello"), r.indexOf("function refuse"));
  assert.ok(hello.indexOf("isBanned") < hello.indexOf("guestJoined("));
  assert.match(r, /linkOpened\(detail\.id, detail\.metadata\)/);
});

test("a link with no hello is dropped after 10 s, pending links cleared on stop", () => {
  const r = src("race.js");
  assert.match(r, /HELLO_WAIT_MS = 10000/);
  assert.match(r, /setTimeout\(\(\) => \{\s*pendingLinks\.delete\(peer\);[\s\S]*?hostConn\.drop\(link\)[\s\S]*?\}, HELLO_WAIT_MS\)/);
  const stop = r.slice(r.indexOf("function stopHostConn"), r.indexOf("async function restartWithFreshCode"));
  assert.match(stop, /clearAllPending\(\)/);
});

console.log(`${passed} chat tests passed`);
