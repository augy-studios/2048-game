// Network races: two to four devices, one board each, all on the same seed.
// One device hosts and shows a code, a link and a QR code; the others join
// with any of them. The host starts the race, everyone plays on their own
// board with the others' boards and scores in view, and the highest score
// wins when every board has ended.
//
// Pairing is js/net.js, per docs/STUN-p2p-spec.md: PeerJS's public broker
// introduces the devices, then they talk directly. A guest that cannot reach
// the host that way retries once through a Cloudflare TURN relay
// (docs/CFTURN-p2p-spec.md). Same wifi, or a hotspot from one of the devices,
// is still the most reliable.
//
// The host is authoritative, as the spec asks. Its device runs every board
// with js/engine.js (js/racecore.js), and a guest only sends the direction it
// wants. The host plays it if it moves anything, and sends every guest a full
// snapshot on every change and 20 times a second: its own board and score,
// and everybody else's. A guest does not show a move until a snapshot has it.
// The seed is not in a snapshot until the race is over, so a guest cannot look
// ahead; each guest's own game, with the moves and the pace marks the server
// wants, comes in one message when the race ends.
//
// Ranking. The host asks the server for the seed (api/game/new, race: true)
// and every guest asks for a game of its own in that race (race_id), which
// carries the same seed without telling the guest. At the end each player
// sends their own moves to /api/game/finish exactly as a solo game does, and
// the server replays them from the seed. See main-site/README.md for what that
// does and does not prove: the host's device holds the seed during the race.
// If the server cannot be reached at the start, the race plays unranked on a
// seed made here, and the screen says so.
//
// The solo game is not touched. Opening this hides it, js/game.js ignores the
// keys while it is hidden, and closing brings it back as it was.

import {
  CODE_LENGTH,
  Guest,
  HOST_SILENT_MS,
  Host,
  PROTOCOL_VERSION,
  REJOIN_FOR_MS,
  RELAY_TIMEOUT_MS,
  describePeerError,
  generateCode,
  getRelayIceServers,
  isRelayed,
  isValidCode,
  normaliseCode,
  rejoinDelay,
} from "./net.js";
import { clientKey as apiClientKey } from "./api.js";
import { BoardView } from "./boardview.js";
import { initChat } from "./chat.js";
import { cleanChat, CHAT_MAX } from "./chat-core.js";
import { createChatHost } from "./chathost.js";
import { getPlayerId, validPlayerId } from "./player-id.js";
import { MatchSearch, formatWait, packMatch, readSavedMatch } from "./matchmaking.js";
import { replay, topTile } from "./engine.js";
import { suspendGame } from "./game.js";
import {
  MAX_PLAYERS,
  cleanCid,
  cleanFinal,
  cleanGuestMessage,
  cleanName,
  cleanSnapshot,
  createRace,
  drain,
  enqueue,
  places,
  rankable,
  standings,
  stop,
  viewOf,
} from "./racecore.js";
import { RankPanel, getRaceTicket, joinRaceTicket } from "./ranked.js";
import { qrToSvg } from "./qr.js";
import { getSettings } from "./settings.js";
import { hydrateIcons } from "./ui.js";

const $ = (id) => document.getElementById(id);
const fmt = (n) => Number(n).toLocaleString();

const HOST_CODE_KEY = "uwu2048.hostCode";
const LAST_CODE_KEY = "uwu2048.lastCode";
const CLIENT_ID_KEY = "uwu2048.clientId";
const NAME_KEY = "uwu2048.raceName";
// sessionStorage: the code that last needed the relay (see join), and this
// tab's game in the race it is in, so a reload can still rank it.
const RELAY_KEY = "uwu2048.relayCode";
const TICKET_KEY = "uwu2048.raceTicket";
// sessionStorage: what this tab was doing, so a reload carries on with it.
const ACTIVE_KEY = "uwu2048.raceActive";
// sessionStorage: the online match this tab is in, so a reload reopens it as
// a party (js/matchmaking.js packMatch).
const MATCH_KEY = "uwu2048.onlineMatch";
// sessionStorage: the hidden ids of players this host removed (a JSON array,
// at most 50), so a reload that hosts the same code keeps them out.
const BANNED_PIDS_KEY = "uwu2048.bannedPids";
// The size last picked for an online match.
const MATCH_SIZE_KEY = "uwu2048.matchSize";
// An online match host starts once the match is full, or after this long with
// at least two players, or gives up with nobody. A guest retries a host that
// has not reached the broker yet every MATCH_RETRY_MS for MATCH_RETRY_FOR_MS.
const MATCH_START_MS = 30000;
const MATCH_RETRY_MS = 2000;
const MATCH_RETRY_FOR_MS = 20000;

// Relay credentials are fetched ahead while a slow direct attempt runs.
const PREFETCH_AFTER_MS = 5000;
// A guest that hears nothing this long says the link looks stale; the host
// drops a guest it has not heard from in this long.
const STALE_MS = 2000;
const SILENT_GUEST_MS = 6000;
// The most time guests get to fetch their game before the race starts anyway.
const READY_MS = 5000;
const TICK_MS = 20;
const SNAPSHOT_MS = 50;
const PING_MS = 1000;
const SWIPE_PX = 28;

const KEYS = { ArrowUp: "U", ArrowDown: "D", ArrowLeft: "L", ArrowRight: "R", w: "U", s: "D", a: "L", d: "R" };

const store = {
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Kept for this page view only.
    }
  },
  remove(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Nothing to forget.
    }
  },
};

const session = {
  get(key) {
    try {
      return sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      sessionStorage.setItem(key, value);
    } catch {
      // Not remembered: the next reconnect tries direct first.
    }
  },
  remove(key) {
    try {
      sessionStorage.removeItem(key);
    } catch {
      // Nothing to forget.
    }
  },
};

let role = null; // "host", "guest" or null
let snap = null; // the snapshot on screen, the same shape on both ends

/* ---- shared ---- */

function clientId() {
  let id = store.get(CLIENT_ID_KEY);
  if (!cleanCid(id)) {
    const abc = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    id = Array.from(crypto.getRandomValues(new Uint8Array(14)), (b) => abc[b % abc.length]).join("");
    store.set(CLIENT_ID_KEY, id);
  }
  return id;
}

const joinLink = (code) => `${location.origin}/join?id=${code}`;

function ownName() {
  // In an online match the name is the leaderboard's, as the search sent it.
  const typed = match ? "" : cleanName($("raceName").value);
  if (typed) store.set(NAME_KEY, typed);
  // Left empty, the host numbers the player.
  return typed || cleanName(getSettings().name);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const UNREACHABLE =
  "Could not reach the other device. Try joining the same wifi, or turn on a hotspot on one and join it from the other. Check the code is still the one on screen.";

const STATUS_TEXT = {
  idle: "",
  connecting: "Connecting.",
  waiting: "Waiting for players. Joining works best on the same wifi, or on a hotspot from this device.",
  connected: "",
  dropped: "The connection dropped. Reconnecting.",
  unreachable: UNREACHABLE,
};

const REJOIN_TEXT = "Host disconnected. Reconnecting.";
let viaRelay = false;

function renderStatus(detail) {
  let text = detail.status === "error" ? detail.message : STATUS_TEXT[detail.status] ?? "";
  if (rejoinSince && detail.status !== "connected") text = REJOIN_TEXT;
  if (detail.relay && detail.status === "connecting") text = "Trying another route.";
  if (detail.relay && detail.status === "connected" && viaRelay) text = "Connected via relay.";
  say(text, detail.status === "error" || detail.status === "unreachable");
  if (detail.status === "connected" || detail.status === "waiting") wakeLock(true);
  if (detail.status === "idle") wakeLock(false);
}

function say(text, error = false) {
  $("raceStatus").textContent = text;
  $("raceStatus").classList.toggle("error", error);
}

// Keeps the screen on while in a race: a phone that sleeps drops out.
let lock = null;
async function wakeLock(on) {
  try {
    if (on && !lock && document.visibilityState === "visible") {
      lock = await navigator.wakeLock?.request("screen");
      lock?.addEventListener?.("release", () => (lock = null));
    } else if (!on && lock) {
      await lock.release();
      lock = null;
    }
  } catch {
    lock = null;
  }
}

/* ---- the screen ---- */

const PANELS = ["raceChoose", "raceSearch", "raceLobby", "racePlay", "raceOver"];
const viewOpen = () => !$("raceView").hidden;

function showPanel(name) {
  for (const id of PANELS) $(id).hidden = id !== name;
}

export function openRace() {
  lastSig = "";
  if (!viewOpen()) {
    suspendGame();
    document.querySelector("main.game").hidden = true;
    $("raceView").hidden = false;
    document.body.classList.add("in-race");
  }
  if (role && snap) render(snap);
  else showChoose();
}

function closeRace() {
  if (role) return;
  cancelSearch();
  match = null;
  $("raceView").hidden = true;
  document.querySelector("main.game").hidden = false;
  document.body.classList.remove("in-race");
}

function showChoose() {
  lastSig = "";
  showPanel("raceChoose");
  $("raceStale").hidden = true;
  say(navigator.onLine === false ? "Network races need a connection to pair." : "");
  $("raceFindBtn").textContent = searchAgain ? "Search again" : "Find a match";
  $("raceMatchSize").value = store.get(MATCH_SIZE_KEY) || "2";
  if (!$("raceName").value) $("raceName").value = store.get(NAME_KEY) || getSettings().name || "";
}

// The race, as one snapshot, whoever's device this is.
const racePanel = new RankPanel({
  area: "raceRankArea",
  form: "raceSubmitForm",
  name: "raceNameInput",
  submit: "raceSubmitBtn",
  msg: "raceRankMsg",
  board: "raceBoardBtn",
});

let ownView = null;
let lastSig = "";
const minis = new Map(); // seat index -> { li, view, name, score }
let drawn = { r: -1, moves: -1, others: "" };

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function tags(s, i) {
  const bits = [];
  if (i === s.you) bits.push("you");
  if (i === 0) bits.push("host");
  if (!s.seats[i].connected) bits.push("away");
  return bits.length ? ` (${bits.join(", ")})` : "";
}

// Draws a snapshot, but only while the race is on screen.
function render(s) {
  snap = s;
  if (chat) syncChatPlayers(s);
  if (!viewOpen()) return;
  // Snapshots come 20 times a second; most are the one before.
  const sig = JSON.stringify([s.phase, s.r, s.you, s.seed, s.seats, role, unrankedReason(), match?.matchId]);
  if (sig === lastSig) return;
  lastSig = sig;

  const host = role === "host";
  document.querySelectorAll("#raceView .host-only").forEach((el) => (el.hidden = !host));
  document.querySelectorAll("#raceView .guest-only").forEach((el) => (el.hidden = host));

  if (s.phase === "lobby") renderLobby(s);
  else if (s.phase === "over") renderOver(s);
  else renderPlay(s);
}

function renderLobby(s) {
  showPanel("raceLobby");
  const list = $("raceLobbyPlayers");
  list.replaceChildren(
    ...s.seats.map((seat, i) => {
      const li = node("li", seat.connected ? "" : "away");
      li.append(node("span", "", seat.name + tags(s, i)));
      if (role === "host" && i > 0 && seat.connected) {
        const remove = node("button", "btn btn-quiet pill", "Remove");
        remove.type = "button";
        remove.setAttribute("aria-label", `Remove ${seat.name} from the game`);
        remove.addEventListener("click", () => askKick(seat.sid, seat.name));
        li.append(remove);
      }
      return li;
    })
  );
  $("raceCount").textContent = match ? `${s.seats.length} of ${match.size} players` : `${s.seats.length} of ${MAX_PLAYERS} players`;
  $("raceMatchNote").hidden = !match;
  if (match) {
    const opts = describeSettings(match.settings);
    $("raceMatchNote").textContent = `Online match${opts ? `. Host's options: ${opts}` : ""}.`;
  }
  $("raceNewCodeBtn").hidden = Boolean(match || resumed);
  if (resumed && role === "host") {
    $("raceMatchNote").hidden = false;
    $("raceMatchNote").textContent = `Reopened your game. Players can rejoin with code ${H.code}.`;
  }
  if (role === "host") {
    const ready = s.seats.filter((x) => x.connected).length >= 2;
    $("raceStartBtn").disabled = !ready;
    $("raceStartNote").textContent = ready ? "" : "Waiting for at least one more player.";
  }
}

function renderPlay(s) {
  showPanel("racePlay");
  const me = s.seats[s.you];

  ownView ??= new BoardView($("raceFrame"));
  const key = `${s.seats.length}:${s.r}`;
  if (drawn.r !== s.r) {
    ownView.clear();
    drawn.moves = -1;
  }
  if (drawn.r !== s.r || drawn.others !== key) buildOthers(s, key);
  drawn.r = s.r;

  if (s.phase === "game") {
    // One move on from the last one shown: slide the tiles there.
    const dir = drawn.moves >= 0 && me.moves === drawn.moves + 1 ? me.d : null;
    ownView.update(me.board, dir);
    drawn.moves = me.moves;
  }
  $("raceScore").textContent = fmt(me.score);
  $("raceTop").textContent = fmt(me.top);
  $("raceStopBtn").disabled = s.phase !== "game" || me.over;
  $("raceFrame").setAttribute("aria-label", `Your board. Score ${fmt(me.score)}. Highest tile ${me.top}.`);

  let note = "";
  if (s.phase === "starting") note = "Getting the race ready.";
  else if (me.over) {
    note = me.stopped
      ? "You stopped. Waiting for the others to finish."
      : "No moves left. Waiting for the others to finish.";
  } else if (unrankedReason()) note = unrankedReason();
  $("raceMine").textContent = note;

  for (const [i, m] of minis) {
    const seat = s.seats[i];
    if (!seat) continue;
    m.view.update(seat.board);
    m.name.textContent = seat.name + (seat.connected ? "" : " (away)");
    m.score.textContent = `${fmt(seat.score)}${seat.over ? (seat.stopped ? ", stopped" : ", done") : ""}`;
    m.li.classList.toggle("done", seat.over);
  }
}

function buildOthers(s, key) {
  drawn.others = key;
  minis.clear();
  const list = $("raceOthers");
  list.replaceChildren();
  s.seats.forEach((seat, i) => {
    if (i === s.you) return;
    const li = node("li", "race-other");
    const frame = node("div", "board-frame glass mini");
    const view = new BoardView(frame, { animate: false });
    const name = node("span", "race-other-name");
    const score = node("span", "race-other-score");
    li.append(frame, name, score);
    list.append(li);
    minis.set(i, { li, view, name, score });
  });
}

// Why this race will not be ranked, or "". Both ends know it.
function unrankedReason() {
  const ticket = role === "host" ? H?.ticket : G.ticket;
  if (!ticket) return "";
  return ticket.unranked ? "The leaderboard was out of reach, so this race is not ranked." : "";
}

function renderOver(s) {
  showPanel("raceOver");
  const sorted = standings(s.seats);
  const place = places(sorted);
  $("raceStandings").replaceChildren(
    ...sorted.map((v, k) => {
      const li = node("li", place[k] === 1 ? "lead" : "");
      li.append(
        node("span", "", `${place[k]}. ${v.name}${tags(s, v.index)}`),
        node("span", "", `${fmt(v.score)} points, top tile ${fmt(v.top)}`)
      );
      return li;
    })
  );
  const winners = sorted.filter((v) => v.score === sorted[0].score);
  $("raceOverTitle").textContent =
    winners.length === 1 ? `${winners[0].name} wins` : `A tie between ${winners.map((v) => v.name).join(" and ")}`;
  $("raceSeedRow").hidden = !s.seed;
  $("raceSeed").textContent = s.seed ?? "";
  if (role === "host") $("raceRematchBtn").disabled = s.seats.filter((x) => x.connected).length < 2;
}

/* ---- playing: keys and swipes, on this device ---- */

// Where a move goes: straight to the host's own board, or to the host.
function play(dir) {
  if (!snap || snap.phase !== "game" || snap.seats[snap.you].over) return;
  if (role === "host") hostInput(0, dir);
  else guest?.send({ type: "input", r: snap.r, dir });
}

function typing(e) {
  const t = e.target;
  return t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
}

function onKey(e) {
  if (!viewOpen() || e.altKey || e.ctrlKey || e.metaKey || typing(e) || document.body.classList.contains("modal-open")) return;
  const dir = KEYS[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (!dir || snap?.phase !== "game") return;
  // Arrow keys would otherwise scroll the page.
  e.preventDefault();
  if (e.repeat) return;
  play(dir);
}

// The same swipes as the solo board: one move per touch, once it has gone
// SWIPE_PX. The frame has touch-action: none.
function wireSwipes(frame) {
  let swipe = null;
  frame.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary || e.button > 0) return;
    swipe = { id: e.pointerId, x: e.clientX, y: e.clientY, done: false };
  });
  frame.addEventListener("pointermove", (e) => {
    if (!swipe || swipe.done || e.pointerId !== swipe.id) return;
    const dx = e.clientX - swipe.x;
    const dy = e.clientY - swipe.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_PX) return;
    swipe.done = true;
    play(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "R" : "L") : dy > 0 ? "D" : "U");
  });
  const end = (e) => {
    if (swipe && e.pointerId === swipe.id) swipe = null;
  };
  frame.addEventListener("pointerup", end);
  frame.addEventListener("pointercancel", end);
  frame.addEventListener("touchmove", (e) => e.preventDefault(), { passive: false });
}

// A button that has to be pressed twice, so a slip does not end a game.
function armed(button, label, armedLabel) {
  let at = 0;
  return () => {
    if (Date.now() - at < 3000) {
      at = 0;
      button.textContent = label;
      return true;
    }
    at = Date.now();
    button.textContent = typeof armedLabel === "function" ? armedLabel() : armedLabel;
    setTimeout(() => {
      if (at && Date.now() - at >= 3000) {
        at = 0;
        button.textContent = label;
      }
    }, 3100);
    return false;
  };
}

/* ---- host ---- */

let hostConn = null;
let H = null; // the host's race
let codeRetryUntil = 0; // after a reload on a stored code: keep asking for it until then
let retriedTaken = false;
let hostTimers = [];
let lastBroadcast = 0;
let lastSilentCheck = 0;

function freshHost(name) {
  return {
    code: null,
    seats: [{ sid: 0, cid: clientId(), name, peer: null, connected: true, heard: 0, ready: true }],
    nextSid: 1, // seat ids, never reused, so muting follows a player
    chat: createChatHost(), // rate limit and the removed players
    phase: "lobby", // "lobby", "starting", "game", "over"
    r: 0, // which race this is, counted from 1
    raceId: null,
    race: null, // js/racecore.js
    ticket: null, // the host's own game: { gameId, unranked }
    readyBy: 0,
    busy: false,
    epoch: 0, // bumped when the code is replaced, so a slow start is dropped
    record: null,
    autoAt: 0, // online match: when the lobby starts by itself
  };
}

function snapshot(you) {
  const playing = H.phase === "game" || H.phase === "over";
  return {
    type: "state",
    v: PROTOCOL_VERSION,
    phase: H.phase,
    r: H.r,
    t: Date.now(),
    you,
    raceId: H.phase === "lobby" ? null : H.raceId,
    // Only once nobody can play on it any more.
    seed: H.phase === "over" ? H.race.seed : undefined,
    seats: H.seats.map((s, i) => ({
      sid: s.sid,
      name: s.name,
      connected: s.connected,
      ...(playing && H.race.boards[i] ? viewOf(H.race.boards[i]) : {}),
    })),
  };
}

// Everyone gets the same boards; only `you` differs.
function sendAll() {
  lastBroadcast = Date.now();
  H.seats.forEach((s, i) => {
    if (i > 0 && s.peer) hostConn?.send(snapshot(i), s.peer);
  });
}

// After a change: the guests hear it, and so does this screen.
function broadcast() {
  if (!H) return;
  sendAll();
  if (role === "host") render(cleanSnapshot(snapshot(0)));
}

function finalFor(i) {
  const b = H.race.boards[i];
  return {
    type: "final",
    r: H.r,
    seed: H.race.seed,
    log: b.game.moves,
    marks: b.marks,
    score: b.game.score,
    top: topTile(b.game.board),
    ranked: rankable(b),
  };
}

const seatOf = (peer) => H.seats.findIndex((s, i) => i > 0 && s.peer === peer);

// A link that has opened but not yet said hello. Nobody is seated, listed or
// displaced until the hello arrives and passes the ban check; one that stays
// silent is dropped.
const HELLO_WAIT_MS = 10000;
const pendingLinks = new Map(); // peer id -> { metadata, timer }

function linkOpened(peer, metadata) {
  clearPending(peer);
  const timer = setTimeout(() => {
    pendingLinks.delete(peer);
    const link = hostConn?.links.get(peer);
    if (link) hostConn.drop(link);
  }, HELLO_WAIT_MS);
  pendingLinks.set(peer, { metadata, timer });
}

function clearPending(peer) {
  const p = pendingLinks.get(peer);
  if (p) clearTimeout(p.timer);
  pendingLinks.delete(peer);
}

function clearAllPending() {
  for (const p of pendingLinks.values()) clearTimeout(p.timer);
  pendingLinks.clear();
}

// The hello of a pending link: refused, or seated.
function pendingHello(peer, m) {
  const p = pendingLinks.get(peer);
  if (!p) return;
  clearPending(peer);
  const pid = m.pid;
  const cid = cleanCid(p.metadata?.cid);
  if (H.chat.isBanned(peer, cid, pid)) return refuse(peer, "kicked");
  if (m.v !== PROTOCOL_VERSION) return refuse(peer, "reload");
  guestJoined(peer, p.metadata, pid);
  const i = seatOf(peer);
  if (i > 0) {
    hostConn.send(snapshot(i), peer);
    if (H.phase === "over") hostConn.send(finalFor(i), peer);
  }
}

function refuse(peer, type) {
  hostConn.send({ type }, peer);
  const link = hostConn.links.get(peer);
  setTimeout(() => link && hostConn.drop(link), 300);
}

function guestJoined(peer, metadata, pid) {
  const cid = cleanCid(metadata?.cid);
  const name = cleanName(metadata?.name);
  if (H.chat.isBanned(peer, cid, pid)) {
    // Removed by the host: told so, and not let back in this session.
    hostConn.send({ type: "kicked" }, peer);
    const link = hostConn.links.get(peer);
    setTimeout(() => link && hostConn.drop(link), 300);
    return;
  }
  // Same stable id, and the same hidden id when both sides have one.
  const i = cid ? H.seats.findIndex((s, j) => j > 0 && s.cid === cid && !(s.pid && pid && s.pid !== pid)) : -1;
  if (i > 0) {
    // Back after a reload or a drop. A link of theirs that has not yet been
    // noticed as dead goes.
    const old = H.seats[i].peer && H.seats[i].peer !== peer ? hostConn.links.get(H.seats[i].peer) : null;
    H.seats[i].peer = peer;
    H.seats[i].connected = true;
    H.seats[i].heard = Date.now();
    if (name) H.seats[i].name = name;
    if (old) hostConn.drop(old);
  } else if (H.phase === "lobby" && H.seats.length < MAX_PLAYERS) {
    H.seats.push({ sid: H.nextSid++, cid, pid, name: name || `Player ${H.seats.length + 1}`, peer, connected: true, heard: Date.now(), ready: false });
  } else {
    hostConn.send({ type: H.phase === "lobby" ? "full" : "started" }, peer);
    const link = hostConn.links.get(peer);
    setTimeout(() => link && hostConn.drop(link), 300);
    return;
  }
  broadcast();
}

function guestGone(peer) {
  const i = seatOf(peer);
  if (i < 0) return;
  H.seats[i].peer = null;
  H.seats[i].connected = false;
  if (H.phase === "lobby") H.seats.splice(i, 1);
  else if (H.phase === "game") checkEnd();
  broadcast();
}

function hostMessage({ message, from }) {
  const m = cleanGuestMessage(message);
  if (m?.type === "hello" && pendingLinks.has(from)) return pendingHello(from, m);
  const i = seatOf(from);
  if (!m || i < 0) return;
  H.seats[i].heard = Date.now();
  switch (m.type) {
    case "hello":
      if (m.v !== PROTOCOL_VERSION) hostConn.send({ type: "reload" }, from);
      else {
        hostConn.send(snapshot(i), from);
        if (H.phase === "over") hostConn.send(finalFor(i), from);
      }
      break;
    case "input":
      if (H.phase === "game" && m.r === H.r) hostInput(i, m.dir);
      break;
    case "stop":
      if (H.phase === "game" && m.r === H.r) hostStop(i);
      break;
    case "ready":
      if (H.phase === "starting" && m.r === H.r) {
        H.seats[i].ready = true;
        checkReady();
      }
      break;
    case "want-final":
      if (H.phase === "over") hostConn.send(finalFor(i), from);
      break;
    case "bye":
      guestLeft(from);
      break;
    case "chat":
      hostChat(i, m.text);
      break;
    default:
      // ping, which only had to be heard.
      break;
  }
}

// Leaving on purpose. With nobody left the code is retired, so a code shown
// to a room for one race does not keep working into the next.
function guestLeft(peer) {
  const link = hostConn.links.get(peer);
  guestGone(peer);
  if (link) hostConn.drop(link);
  if (!resumed && H.phase === "lobby" && !H.seats.some((s, i) => i > 0 && s.connected)) restartWithFreshCode();
}

// A chat message from seat i (0 is this device): cleaned, rate limited and
// relayed to everyone, the sender too, so every screen shows the same text.
// The host relays even with its own chat switched off.
function hostChat(i, raw) {
  const seat = H?.seats[i];
  if (!seat) return;
  const result = H.chat.handle(seat.cid || `sid${seat.sid}`, raw);
  if (!result) return;
  if (result.slow) {
    if (i === 0) chat.system("Slow down a little.");
    else if (seat.peer) hostConn?.send({ type: "chatSlow" }, seat.peer);
    return;
  }
  const message = { type: "chat", from: seat.sid, name: seat.name, text: result.text };
  hostConn?.send(message);
  showChat(message);
}

// Host only: take a player out for the rest of the session.
function hostKick(i) {
  const seat = H?.seats[i];
  if (!seat || i === 0) return;
  const peer = seat.peer;
  H.chat.ban(peer, seat.cid, seat.pid);
  session.set(BANNED_PIDS_KEY, JSON.stringify(H.chat.pids()));
  if (peer) {
    hostConn.send({ type: "kicked" }, peer);
    const link = hostConn.links.get(peer);
    setTimeout(() => link && hostConn.drop(link), 300);
    guestGone(peer);
  } else {
    if (H.phase === "lobby") H.seats.splice(i, 1);
    broadcast();
  }
  if (!match && !resumed && H.phase === "lobby" && !H.seats.some((s, j) => j > 0 && s.connected)) restartWithFreshCode();
}

function hostInput(i, dir) {
  const board = H?.race?.boards[i];
  if (H?.phase !== "game" || !board || !enqueue(board, dir)) return;
  // Played now if the board is due a move, else on the next tick.
  if (drain(H.race, Date.now())) changed();
}

function hostStop(i) {
  const t = Date.now() - H.race.startedAt;
  if (stop(H.race.boards[i], t)) changed();
}

// After any change to a board: maybe the race is over, and everyone hears.
function changed() {
  checkEnd();
  broadcast();
}

// The race ends when every board that is still being played has ended. A
// board whose player has gone is ended with it, as stopped.
function checkEnd() {
  if (H.phase !== "game") return;
  const playing = H.race.boards.some((b, i) => !b.over && H.seats[i].connected);
  if (playing) return;
  const t = Date.now() - H.race.startedAt;
  H.race.boards.forEach((b) => stop(b, t));
  H.phase = "over";
  H.seats.forEach((s, i) => {
    if (i > 0 && s.peer) hostConn?.send(finalFor(i), s.peer);
  });
  rankOwn();
}

// The host's own game goes on the leaderboard like a solo one.
function rankOwn() {
  const b = H.race.boards[0];
  H.record = recordOf(
    H.ticket,
    { log: b.game.moves, marks: b.marks, score: b.game.score, top: topTile(b.game.board), ranked: rankable(b) }
  );
  racePanel.rank(H.record, () => {});
}

// What ranked.js's panel needs for a game. `ticket` is { gameId, unranked }.
function recordOf(ticket, f) {
  return {
    gameId: ticket?.gameId ?? null,
    unranked: ticket?.unranked ?? "unreachable",
    assisted: false,
    undone: false,
    // A game that ended early with moves left would be refused as unfinished.
    unrankedNote: f.ranked ? null : "You stopped before this game ended, so it is not ranked.",
    rank: { finished: false, submitted: null },
    stats: { score: f.score, top_tile: f.top },
    moves: f.log,
    marks: f.marks,
  };
}

async function hostStartRace() {
  if (H) H.autoAt = 0;
  if (!H || H.busy || (H.phase !== "lobby" && H.phase !== "over")) return;
  H.seats = H.seats.filter((s) => s.connected);
  if (H.seats.length < 2) return;
  H.busy = true;
  const epoch = H.epoch;
  racePanel.hide();
  $("raceStartBtn").disabled = true;
  $("raceRematchBtn").disabled = true;
  const ticket = await getRaceTicket();
  if (!H || H.epoch !== epoch) return; // left, or the code changed, while the server answered
  H.busy = false;

  H.r += 1;
  H.raceId = ticket.raceId;
  H.ticket = ticket;
  H.record = null;
  H.race = createRace(ticket.seed, H.seats.length);
  H.seats.forEach((s, i) => (s.ready = i === 0));
  H.phase = "starting";
  H.readyBy = Date.now() + READY_MS;
  broadcast();
  checkReady();
}

// Guests fetch their games from the server while the race is "starting", so
// every game's clock begins at about the same moment as the race's. Waiting
// stops once they are all ready, or after READY_MS: a guest that never
// answers just plays unranked.
function checkReady() {
  if (H.phase !== "starting") return;
  const waiting = H.seats.some((s) => s.connected && !s.ready);
  if (waiting && Date.now() < H.readyBy) return;
  H.race.startedAt = Date.now();
  H.phase = "game";
  broadcast();
}

function hostTick() {
  if (!H) return;
  const now = Date.now();
  if (H.phase === "starting") checkReady();
  if (H.autoAt && match && H.phase === "lobby") matchAutoStart(now);
  if (H.phase === "game" && drain(H.race, now)) changed();
  // The snapshot is also the heartbeat.
  if (now - lastBroadcast >= SNAPSHOT_MS) sendAll();

  if (now - lastSilentCheck >= 500) {
    lastSilentCheck = now;
    // Guests heard from in a while have gone, whatever PeerJS says.
    H.seats.forEach((s, i) => {
      if (i > 0 && s.peer && s.heard && now - s.heard > SILENT_GUEST_MS) {
        const link = hostConn?.links.get(s.peer);
        if (link) hostConn.drop(link);
        guestGone(s.peer);
      }
    });
  }
}

async function startHosting() {
  if (hostConn || role === "guest") return;
  role = "host";
  H = freshHost(ownName() || "Host");
  let sameCode = false;
  if (match?.role === "host") {
    // An online match: exactly the matched code, and never the stored one.
    H.code = match.code;
    H.autoAt = Date.now() + MATCH_START_MS;
  } else if (resumed) {
    H.code = resumed.code;
    sameCode = true;
  } else {
    sameCode = isValidCode(store.get(HOST_CODE_KEY));
    H.code = sameCode ? normaliseCode(store.get(HOST_CODE_KEY)) : generateCode();
    codeRetryUntil = sameCode ? Date.now() + MATCH_RETRY_FOR_MS : 0;
    session.set(ACTIVE_KEY, JSON.stringify({ role: "host" }));
  }
  // The same code again after a reload keeps its removed players out; a
  // brand-new game starts with none.
  if (sameCode) H.chat.restorePids(readBannedPids());
  else session.remove(BANNED_PIDS_KEY);
  await connectHost();
}

function readBannedPids() {
  try {
    const list = JSON.parse(session.get(BANNED_PIDS_KEY) ?? "[]");
    return Array.isArray(list) ? list.slice(0, 50) : [];
  } catch {
    return [];
  }
}

async function connectHost() {
  if (!match && !resumed) store.set(HOST_CODE_KEY, H.code);
  showCode(H.code);
  broadcast();

  const mine = new Host({ maxGuests: MAX_PLAYERS - 1 });
  hostConn = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (hostConn !== mine) return;
    if (detail.taken && match) {
      failMatch("That match code is already in use. Search again.");
      return;
    }
    if (detail.taken && resumed) {
      // The broker may still hold the code from before the reload: same code,
      // again and again for a while.
      if (Date.now() - resumed.since < MATCH_RETRY_FOR_MS) {
        clearTimeout(matchTimer);
        matchTimer = setTimeout(() => {
          if (hostConn === mine && resumed) {
            stopHostConn();
            connectHost();
          }
        }, MATCH_RETRY_MS);
      } else {
        const text = "That code is still in use. Host a new race instead.";
        leave();
        say(text, true);
      }
      return;
    }
    if (detail.taken && codeRetryUntil && Date.now() < codeRetryUntil) {
      // Back from a reload: the broker may still hold the code, so the same
      // code again for a while before a new one.
      clearTimeout(matchTimer);
      matchTimer = setTimeout(() => {
        if (hostConn === mine && role === "host") {
          stopHostConn();
          connectHost();
        }
      }, MATCH_RETRY_MS);
      return;
    }
    if (detail.taken && !retriedTaken) {
      // Another tab holds it, or the broker has not let go of it yet.
      retriedTaken = true;
      restartWithFreshCode();
      return;
    }
    if (detail.status === "waiting") {
      retriedTaken = false;
      codeRetryUntil = 0;
    }
    renderStatus(detail);
  });
  mine.addEventListener("join", ({ detail }) => hostConn === mine && H && linkOpened(detail.id, detail.metadata));
  mine.addEventListener("leave", ({ detail }) => {
    if (hostConn !== mine) return;
    clearPending(detail.id);
    if (H) guestGone(detail.id);
  });
  mine.addEventListener("message", ({ detail }) => hostConn === mine && H && hostMessage(detail));
  hostTimers.forEach(clearInterval);
  hostTimers = [setInterval(hostTick, TICK_MS)];

  try {
    await mine.start(H.code);
  } catch {
    if (hostConn === mine) say("Could not load pairing. Check your connection.", true);
  }
}

// `farewell` is a last message for the guests, such as { type: "bye" }.
function stopHostConn(farewell) {
  hostTimers.forEach(clearInterval);
  hostTimers = [];
  clearAllPending();
  const conn = hostConn;
  hostConn = null;
  conn?.close(farewell);
}

// A new code, with a clean lobby: whoever held the old one is gone.
async function restartWithFreshCode() {
  if (!H) return;
  stopHostConn({ type: "bye" });
  if (!resumed) store.remove(HOST_CODE_KEY);
  codeRetryUntil = 0;
  H.epoch += 1;
  H.busy = false;
  H.code = generateCode();
  H.seats = [H.seats[0]];
  H.phase = "lobby";
  H.race = null;
  H.raceId = null;
  racePanel.hide();
  await connectHost();
}

function showCode(code) {
  const link = joinLink(code);
  $("raceCode").textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
  $("raceLink").textContent = link.replace(/^https?:\/\//, "");
  $("raceLink").href = link;
  $("raceQr").innerHTML = qrToSvg(link);
}

/* ---- online matches ---- */

let search = null; // the MatchSearch in progress
let match = null; // the match found: { matchId, role, code, size, players, settings, since }
let matchTimer = null;
let searchAgain = false;
// After a reload: the online match reopened as an ordinary party. A host
// keeps the same code and never touches the stored personal host code; a guest
// retries a host that is reloading too, as the match flow does.
let resumed = null; // { code, settings } for a resumed host
let resumeJoin = null; // { since } for a resumed guest

const describeSettings = (settings) => Object.values(settings ?? {}).map(String).join(", ");

function startSearch() {
  if (role || search) return;
  if (navigator.onLine === false) {
    say("Finding a match needs a connection.", true);
    return;
  }
  const size = Math.min(MAX_PLAYERS, Math.max(2, Number($("raceMatchSize").value) || 2));
  store.set(MATCH_SIZE_KEY, String(size));
  searchAgain = false;
  match = null;
  const mine = new MatchSearch({
    clientKey: apiClientKey(),
    size,
    code: generateCode(),
    name: cleanName(getSettings().name),
    // What this player would host with. Online matches are ranked races.
    settings: { mode: "Ranked race" },
  });
  search = mine;
  mine.addEventListener("status", ({ detail }) => search === mine && renderSearch(detail, size));
  mine.addEventListener("matched", ({ detail }) => {
    if (search !== mine) return;
    search = null;
    onMatched(detail);
  });
  mine.addEventListener("error", ({ detail }) => {
    if (search !== mine) return;
    search = null;
    failMatch(detail.message, false);
  });
  showPanel("raceSearch");
  $("raceSearchTitle").textContent = "Searching for players";
  $("raceSearchPlayers").hidden = true;
  $("raceSearchSettings").hidden = true;
  say("");
  renderSearch({ waitedMs: 0, searching: 0 }, size);
  mine.start();
}

function cancelSearch() {
  const s = search;
  search = null;
  s?.cancel();
}

function renderSearch(detail, size) {
  const others = detail.searching === 1 ? "1 other is searching" : `${detail.searching} others are searching`;
  $("raceSearchInfo").textContent = `Searching for players… ${formatWait(detail.waitedMs)}. ${others} for a ${size} player match.`;
}

function onMatched(detail) {
  if (!isValidCode(detail.code)) {
    failMatch("The match could not be set up. Search again.", false);
    return;
  }
  match = { ...detail, since: Date.now() };
  session.set(MATCH_KEY, packMatch(match));
  showPanel("raceSearch");
  $("raceSearchTitle").textContent = "Match found";
  $("raceSearchInfo").textContent = detail.role === "host" ? "You are hosting. Starting the lobby." : "Joining the host.";
  $("raceSearchPlayers").hidden = false;
  $("raceSearchPlayers").replaceChildren(
    ...detail.players.map((p) => {
      const li = node("li");
      li.append(node("span", "", cleanName(p.name) || "Player"));
      if (p.host) li.append(node("small", "", " host"));
      return li;
    })
  );
  const opts = describeSettings(detail.settings);
  $("raceSearchSettings").hidden = !opts;
  $("raceSearchSettings").textContent = `Host's options: ${opts}`;
  if (detail.role === "host") startHosting();
  else join(detail.code, { fromMatch: true });
}

// A match that cannot go ahead: back to the first screen, with the reason
// and a way to search again.
function failMatch(text, wasMatch = true) {
  clearTimeout(matchTimer);
  session.remove(MATCH_KEY);
  if (wasMatch && role) leave();
  match = null;
  searchAgain = true;
  showChoose();
  say(text, true);
}

// Host side: start when the match is full, or after 30 seconds with at least
// two players; with nobody by then, stop.
function matchAutoStart(now) {
  const present = H.seats.filter((x) => x.connected).length;
  if (present >= match.size || (now >= H.autoAt && present >= 2)) {
    hostStartRace();
  } else if (now >= H.autoAt) {
    H.autoAt = 0;
    failMatch("Nobody joined the match. Search again.");
  }
}

/* ---- guest ---- */

let guest = null;
let guestCode = "";
let lastHeard = 0;
let staleTimer = null;
let rejoins = 0;
// The guest's view of the race it is in.
const G = { r: -1, lastT: 0, ticket: null, fetching: null, final: null, record: null, askedAt: 0, readyAt: 0 };

function resetGuestRace(r) {
  G.r = r;
  G.final = null;
  G.record = null;
  G.fetching = null;
  G.askedAt = 0;
  G.readyAt = 0;
  racePanel.hide();
}

// This tab's game in the race, if a reload left one.
function savedTicket(raceId) {
  try {
    const t = JSON.parse(session.get(TICKET_KEY) ?? "null");
    if (t && t.raceId === raceId && (t.gameId === null || typeof t.gameId === "string")) return { raceId, gameId: t.gameId, unranked: t.unranked ?? null };
  } catch {
    // Unreadable: fetch again.
  }
  return null;
}

// Takes this guest's own game in the host's race, which has the host's seed
// and does not say what it is, then tells the host it is ready.
async function fetchTicket(s) {
  const raceId = s.raceId;
  const fetching = (async () => {
    await null; // `fetching` exists once this has yielded
    const t = raceId ? await joinRaceTicket(raceId) : { gameId: null, unranked: "unreachable" };
    if (G.fetching !== fetching) return;
    G.ticket = { raceId, ...t };
    session.set(TICKET_KEY, JSON.stringify(G.ticket));
    G.fetching = null;
    if (snap) render(snap);
  })();
  G.fetching = fetching;
  await fetching;
}

function onSnapshot(s) {
  if (s.t < G.lastT) return;
  G.lastT = s.t;
  if (s.r !== G.r) {
    resetGuestRace(s.r);
    G.ticket = s.phase !== "lobby" ? savedTicket(s.raceId) : null;
    if (s.phase !== "lobby" && !s.raceId) G.ticket = { raceId: null, gameId: null, unranked: "unreachable" };
  }
  const now = Date.now();
  if ((s.phase === "starting" || s.phase === "game") && !G.ticket && !G.fetching) fetchTicket(s);
  if (s.phase === "starting" && G.ticket && now - G.readyAt > 500) {
    G.readyAt = now;
    guest?.send({ type: "ready", r: s.r });
  }
  if (s.phase === "over" && !G.final && now - G.askedAt > 1000) {
    G.askedAt = now;
    guest?.send({ type: "want-final" });
  }
  render(s);
}

async function onFinal(f) {
  if (f.r !== G.r || G.final) return;
  G.final = f;
  if (G.fetching) await G.fetching;
  // The host is trusted with the moves, but a result that does not even
  // replay to its own score is not put forward for ranking.
  const game = replay(f.seed, f.log);
  const ok = game && game.score === f.score && topTile(game.board) === f.top;
  G.record = recordOf(ok ? G.ticket : { gameId: null, unranked: "unreachable" }, f);
  racePanel.rank(G.record, () => {});
}

async function join(input, { forceRelay = false, fromMatch = false } = {}) {
  if (!fromMatch && !(match && role === "guest")) {
    // Joining by hand leaves any search or match behind.
    cancelSearch();
    match = null;
  }
  const code = normaliseCode(input);
  if (!isValidCode(code)) {
    say(`A code is ${CODE_LENGTH} characters.`, true);
    $("raceJoinCode").focus();
    return;
  }
  if (role === "host") return;
  guestCode = code;
  role = "guest";
  session.set(ACTIVE_KEY, JSON.stringify({ role: "guest", code }));
  if (!snap) say("Connecting.");
  // Skip the direct attempt if this code needed the relay last time.
  await attempt(forceRelay || session.get(RELAY_KEY) === code ? "relay" : "direct");
}

// Joining follows docs/CFTURN-p2p-spec.md: a direct, STUN only attempt first,
// and if that reports unreachable, one more attempt through the Cloudflare
// relay. The guest stays "connecting" across the switch. A relay that cannot
// be had (switched off, rate limited, offline) ends in the same unreachable
// message as the STUN only build.
let mode = "direct"; // "direct" | "relay"
let attemptId = 0;
let prefetch = null;
let prefetchTimer = null;

async function attempt(next) {
  const id = ++attemptId;
  mode = next;
  viaRelay = false;
  clearTimeout(prefetchTimer);
  const old = guest;
  guest = null;
  old?.close();

  let iceServers; // undefined: STUN only
  if (mode === "relay") {
    if (!snap) renderStatus({ status: "connecting", relay: true });
    const pending = prefetch;
    prefetch = null;
    iceServers = await (pending || getRelayIceServers());
    if (id !== attemptId || role !== "guest") return; // left, or superseded
    if (!iceServers) {
      // Relay unavailable: reported exactly as the STUN only build does.
      if (rejoinSince) scheduleRejoin();
      else failJoin(UNREACHABLE);
      return;
    }
  }

  const mine = new Guest();
  guest = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (guest === mine) onGuestStatus(mine, { ...detail, relay: mode === "relay" });
  });
  mine.addEventListener("message", ({ detail: { message } }) => {
    if (guest !== mine) return;
    lastHeard = Date.now();
    if (message?.type === "state") {
      const s = cleanSnapshot(message);
      if (s) onSnapshot(s);
    } else if (message?.type === "final") {
      const f = cleanFinal(message);
      if (f) onFinal(f);
    } else if (message?.type === "chat") {
      const text = cleanChat(message.text);
      if (text !== null) showChat({ from: message.from, name: cleanName(message.name, "Player"), text });
    } else if (message?.type === "chatSlow") chat.system("Slow down a little.");
    else if (message?.type === "kicked") removedByHost();
    else if (message?.type === "bye") hostLeft();
    else if (message?.type === "host-reload") hostGone(mine);
    else if (message?.type === "full") failJoin("This race is full: four players at most.");
    else if (message?.type === "started") failJoin("That race has already started. Join when it is back in the lobby.");
    else if (message?.type === "reload") failJoin("The host is on a newer version. Reload this page to join.");
  });

  try {
    await mine.connect(
      guestCode,
      { cid: clientId(), name: ownName() },
      { hello: { pid: getPlayerId() }, iceServers, timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined }
    );
    store.set(LAST_CODE_KEY, guestCode);
  } catch {
    if (guest !== mine) return;
    failJoin("Could not load pairing. Check your connection.");
    return;
  }
  clearInterval(staleTimer);
  staleTimer = setInterval(() => {
    if (guest?.status !== "connected") return;
    // Nothing else to say: this tells the host we are here.
    guest.send({ type: "ping" });
    $("raceStale").hidden = Date.now() - lastHeard < STALE_MS;
    if (snap && Date.now() - lastHeard > HOST_SILENT_MS) hostGone(guest);
  }, PING_MS);
}

// The host left on purpose: the menu, not a frozen board.
function hostLeft() {
  leave();
  say("The host left the game.", true);
}

// The host is gone (reloading, closed or silent): hang up the dead link and
// keep asking for the same code, 1.5s, 3s, then every 5s, for two minutes.
let rejoinSince = 0;
let rejoinStep = 0;
let rejoinTimer = null;

function stopRejoin() {
  clearTimeout(rejoinTimer);
  rejoinSince = 0;
  rejoinStep = 0;
}

function hostGone(mine) {
  if (guest !== mine || role !== "guest" || !snap) return;
  guest = null;
  mine.close();
  $("raceStale").hidden = true;
  if (!rejoinSince) rejoinSince = Date.now();
  say(REJOIN_TEXT);
  scheduleRejoin();
}

function scheduleRejoin() {
  clearTimeout(rejoinTimer);
  if (!rejoinSince || role !== "guest") return;
  if (Date.now() - rejoinSince > REJOIN_FOR_MS) {
    // Out of patience: the first screen, with the code ready to try again.
    const code = guestCode;
    leave();
    store.set(LAST_CODE_KEY, code);
    $("raceJoinCode").value = code;
    say("Could not reach the host. Press Join to try again.", true);
    return;
  }
  rejoinTimer = setTimeout(() => role === "guest" && rejoinSince && join(guestCode), rejoinDelay(rejoinStep++));
}

function rejoinNow() {
  clearTimeout(rejoinTimer);
  rejoinStep = 0;
  join(guestCode);
}

// The host took this device out of the game.
function removedByHost() {
  leave();
  say("The host removed you from the game.", true);
}

function onGuestStatus(mine, detail) {
  if (detail.status === "connecting" && mode === "direct") {
    // Warm the relay credentials while a slow direct attempt is still running.
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      if (mode === "direct" && guest === mine && mine.status === "connecting") prefetch = getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  } else if (detail.status !== "connecting") {
    clearTimeout(prefetchTimer);
  }

  // The direct path failed: one retry through the relay, never more. The
  // user sees "connecting" throughout, never this unreachable.
  if (detail.status === "unreachable" && mode === "direct") {
    attempt("relay");
    return;
  }

  // Rejoining a host that is gone: a refusal now, such as the code not being
  // registered yet, only means ask again.
  if (rejoinSince && (detail.status === "error" || detail.status === "unreachable")) {
    guest = null;
    mine.close();
    scheduleRejoin();
    return;
  }

  renderStatus(detail);
  if (detail.status === "connected") {
    rejoins = 0;
    stopRejoin();
    prefetch = null;
    G.lastT = 0;
    lastHeard = Date.now();
    $("raceStale").hidden = true;
    if (detail.relay) session.set(RELAY_KEY, guestCode);
    else session.remove(RELAY_KEY);
    // A relay attempt keeps the STUN entries, so a direct pair can still win.
    if (detail.relay) {
      isRelayed(mine.link).then((yes) => {
        if (guest !== mine || mine.status !== "connected") return;
        viaRelay = yes;
        renderStatus({ status: "connected", relay: yes });
      });
    }
  }
  // A match's host may not have reached the broker yet: ask again for a while.
  if ((match?.role === "guest" || resumeJoin) && !snap && detail.status === "error" && detail.message === describePeerError({ type: "peer-unavailable" })) {
    if (Date.now() - (match?.since ?? resumeJoin.since) < MATCH_RETRY_FOR_MS) {
      clearTimeout(matchTimer);
      matchTimer = setTimeout(() => {
        if ((match || resumeJoin) && role === "guest" && guest === mine) join(guestCode, { fromMatch: true });
      }, MATCH_RETRY_MS);
    } else if (match) {
      failMatch("The host of the match could not be reached. Search again.");
    } else {
      failJoin(detail.message);
    }
    return;
  }
  // Never got in: back to the first screen, with the reason.
  if ((detail.status === "unreachable" || detail.status === "error") && !snap) {
    failJoin(detail.status === "error" ? detail.message : UNREACHABLE);
    return;
  }
  // Back by itself after a drop, a few times; never after unreachable,
  // since the network has not changed.
  if (detail.status === "dropped" && snap) {
    hostGone(mine);
  } else if (detail.status === "dropped" && rejoins < 5) {
    rejoins += 1;
    setTimeout(() => guest === mine && join(guestCode), 1500);
  }
}

// A join that never got in leaves the person on the first screen, with the
// reason. One that had a race and lost the link keeps trying instead.
function failJoin(text) {
  if (match && !snap) {
    failMatch(text);
    return;
  }
  const g = guest;
  guest = null;
  role = null;
  resumeJoin = null;
  session.remove(MATCH_KEY);
  attemptId++;
  clearInterval(staleTimer);
  session.remove(ACTIVE_KEY);
  g?.close();
  stopRejoin();
  if (snap) leave();
  say(text, true);
}

/* ---- leaving ---- */

function leave() {
  clearTimeout(matchTimer);
  match = null;
  resumed = null;
  resumeJoin = null;
  session.remove(MATCH_KEY);
  session.remove(BANNED_PIDS_KEY);
  if (role === "host") {
    stopHostConn({ type: "bye" });
    H = null;
  } else if (role === "guest") {
    stopRejoin();
    attemptId++;
    clearTimeout(prefetchTimer);
    prefetch = null;
    guest?.leave();
    guest = null;
    clearInterval(staleTimer);
    store.remove(LAST_CODE_KEY);
    session.remove(RELAY_KEY);
    session.remove(TICKET_KEY);
  }
  role = null;
  snap = null;
  lastSig = "";
  viaRelay = false;
  session.remove(ACTIVE_KEY);
  chatSig = "";
  chat?.setActive(false);
  G.r = -1;
  G.ticket = null;
  G.lastT = 0;
  racePanel.hide();
  drawn = { r: -1, moves: -1, others: "" };
  ownView?.clear();
  wakeLock(false);
  if (viewOpen()) showChoose();
}

/* ---- chat ---- */

let chat = null;
let chatSig = "";

function sendChat(text) {
  if (role === "host") hostChat(0, text);
  else guest?.send({ type: "chat", text: text.slice(0, CHAT_MAX) });
}

function showChat({ from, name, text }) {
  const own = Boolean(snap) && snap.seats[snap.you]?.sid === from;
  chat?.receive({ from, name, text, own });
}

// Who is in the session, for the panel's mute and remove buttons.
function syncChatPlayers(s) {
  const players = s.seats.map((seat, i) => ({
    sid: seat.sid,
    name: seat.name,
    self: i === s.you,
    canKick: role === "host" && i > 0 && seat.connected,
  }));
  const sig = JSON.stringify(players);
  if (sig === chatSig) return;
  chatSig = sig;
  chat.setActive(true);
  chat.setPlayers(players);
}

function askKick(sid, name) {
  if (role !== "host" || !H) return;
  if (!window.confirm(`Remove ${name}?`)) return;
  const i = H.seats.findIndex((x) => x.sid === sid);
  if (i > 0) hostKick(i);
}

/* ---- start ---- */

export function initRace() {
  chat = initChat({ send: sendChat, kick: askKick });
  $("netBtn").addEventListener("click", openRace);
  $("raceBackBtn").addEventListener("click", closeRace);
  $("raceHostBtn").addEventListener("click", () => {
    cancelSearch();
    match = null;
    startHosting();
  });
  $("raceFindBtn").addEventListener("click", startSearch);
  $("raceSearchCancel").addEventListener("click", () => {
    cancelSearch();
    clearTimeout(matchTimer);
    if (role) leave();
    match = null;
    showChoose();
  });
  $("raceJoinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    join($("raceJoinCode").value);
  });
  $("raceJoinCode").addEventListener("input", (e) => {
    const c = normaliseCode(e.target.value);
    if (c !== e.target.value) e.target.value = c;
  });
  $("raceStartBtn").addEventListener("click", hostStartRace);
  $("raceRematchBtn").addEventListener("click", hostStartRace);
  $("raceLobbyBtn").addEventListener("click", () => {
    if (H?.phase !== "over") return;
    H.seats = H.seats.filter((s) => s.connected);
    H.phase = "lobby";
    H.race = null;
    H.raceId = null;
    racePanel.hide();
    broadcast();
  });
  $("raceNewCodeBtn").addEventListener("click", () => role === "host" && restartWithFreshCode());
  $("raceCopyBtn").addEventListener("click", async () => {
    if (!H) return;
    $("raceCopyLabel").textContent = (await copyText(joinLink(H.code))) ? "Copied" : "Copy failed";
    setTimeout(() => ($("raceCopyLabel").textContent = "Copy link"), 2000);
  });
  racePanel.init();

  const stopArmed = armed($("raceStopLabel"), "Stop", "Tap again");
  $("raceStopBtn").addEventListener("click", () => {
    if (!snap || snap.phase !== "game" || snap.seats[snap.you].over || !stopArmed()) return;
    if (role === "host") hostStop(0);
    else guest?.send({ type: "stop", r: snap.r });
  });
  document.querySelectorAll("[data-race-leave]").forEach((btn) => {
    const label = btn.querySelector(".race-btn-label");
    const sure = armed(label, "Leave", () => (role === "host" ? "Tap again to end the race" : "Tap again to leave"));
    btn.addEventListener("click", () => {
      // Mid race, once is a slip.
      if ((snap?.phase === "game" || snap?.phase === "starting") && !sure()) return;
      leave();
    });
  });

  wireSwipes($("raceFrame"));
  document.addEventListener("keydown", onKey);
  hydrateIcons($("raceView"));

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (role) wakeLock(true);
    // Back from the background with a channel that died meanwhile.
    if (role === "guest" && guest?.status === "dropped") join(guestCode);
    else if (role === "guest" && rejoinSince) rejoinNow();
  });
  // A host that reloads or closes tells its guests, who then keep asking.
  window.addEventListener("pagehide", () => {
    if (role !== "host" || !hostConn) return;
    // An ordinary party with guests or a race on: reopened on this code after the reload.
    const busy = H && (H.phase !== "lobby" || H.seats.some((x, i) => i > 0 && x.connected));
    if (busy && !match) {
      session.set(MATCH_KEY, packMatch({ role: "host", code: H.code, size: Math.max(2, H.seats.length), players: [], settings: resumed?.settings ?? {} }));
    }
    hostConn.send({ type: "host-reload" });
  });
  // A reload loses a race in progress; ask first.
  window.addEventListener("beforeunload", (e) => {
    if (role && (snap?.phase === "game" || snap?.phase === "starting")) e.preventDefault();
  });

  // From a join link (/join?id=CODE), or from last time.
  const fromLink = normaliseCode(new URLSearchParams(location.search).get("id"));
  $("raceJoinCode").value = fromLink || normaliseCode(store.get(LAST_CODE_KEY));
  if (location.pathname === "/join" || fromLink) {
    history.replaceState(null, "", "/");
    openRace();
    if (isValidCode(fromLink)) join(fromLink);
    return;
  }

  // A reload in the middle of a race: back to the same pairing. A host
  // comes back to its lobby on the same code (its race is gone, and the
  // guests rejoin it); a guest to the host's code and its own seat.
  // An online match reopens as an ordinary party, first. Never a new search.
  const saved = readSavedMatch(session.get(MATCH_KEY));
  if (!saved) session.remove(MATCH_KEY);
  else if (saved.role === "host") {
    resumed = { code: saved.code, settings: saved.settings, since: Date.now() };
    openRace();
    startHosting();
    return;
  } else {
    resumeJoin = { since: Date.now() };
    openRace();
    join(saved.code, { fromMatch: true });
    return;
  }

  let active = null;
  try {
    active = JSON.parse(session.get(ACTIVE_KEY) ?? "null");
  } catch {
    // Unreadable: start from the first screen.
  }
  if (active?.role === "host") {
    openRace();
    startHosting();
  } else if (active?.role === "guest" && isValidCode(active.code)) {
    openRace();
    join(active.code);
  }
}

// For testing the relay from the console: join("CODE", { forceRelay: true }).
export { join };
