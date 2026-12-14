// The host's side of live chat, with no page and no network attached so it
// can be tested alone. js/race.js drives it.
//
// A guest sends raw text; the host is the only one that cleans, rate limits
// and relays it. It also keeps the list of players removed from this session.

import { cleanChat, makeRateLimit } from "./chat-core.js";
import { validPlayerId } from "./player-id.js";

export const MAX_BANNED_PIDS = 50;

export function createChatHost() {
  const limit = makeRateLimit();
  const bannedPeers = new Set();
  const bannedKeys = new Set();
  const bannedPids = new Set();
  return {
    // One message from `sender` (a stable id for that player). Returns
    // { text } to relay, { slow: true } to tell only the sender, or null to drop.
    handle(sender, raw, now = Date.now()) {
      const text = cleanChat(raw);
      if (text === null) return null;
      if (!limit.allow(sender, now)) return { slow: true };
      return { text };
    },
    // A removed player: refused by peer id, by client key if it has one, and
    // by the hidden player id (js/player-id.js) if it sent a valid one.
    ban(peer, key, pid) {
      if (peer) bannedPeers.add(peer);
      if (key) bannedKeys.add(key);
      if (validPlayerId(pid) && bannedPids.size < MAX_BANNED_PIDS) bannedPids.add(pid);
    },
    isBanned(peer, key, pid) {
      const id = validPlayerId(pid);
      return Boolean((peer && bannedPeers.has(peer)) || (key && bannedKeys.has(key)) || (id && bannedPids.has(id)));
    },
    // The banned player ids, to keep across a host reload on the same code.
    pids() {
      return [...bannedPids];
    },
    restorePids(list) {
      if (!Array.isArray(list)) return;
      for (const pid of list) if (validPlayerId(pid) && bannedPids.size < MAX_BANNED_PIDS) bannedPids.add(pid);
    },
    forget(sender) {
      limit.forget(sender);
    },
  };
}
