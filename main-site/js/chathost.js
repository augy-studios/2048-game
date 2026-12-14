// The host's side of live chat, with no page and no network attached so it
// can be tested alone. js/race.js drives it.
//
// A guest sends raw text; the host is the only one that cleans, rate limits
// and relays it. It also keeps the list of players removed from this session.

import { cleanChat, makeRateLimit } from "./chat-core.js";

export function createChatHost() {
  const limit = makeRateLimit();
  const bannedPeers = new Set();
  const bannedKeys = new Set();
  return {
    // One message from `sender` (a stable id for that player). Returns
    // { text } to relay, { slow: true } to tell only the sender, or null to drop.
    handle(sender, raw, now = Date.now()) {
      const text = cleanChat(raw);
      if (text === null) return null;
      if (!limit.allow(sender, now)) return { slow: true };
      return { text };
    },
    // A removed player: refused by peer id, and by client key if it has one.
    ban(peer, key) {
      if (peer) bannedPeers.add(peer);
      if (key) bannedKeys.add(key);
    },
    isBanned(peer, key) {
      return Boolean((peer && bannedPeers.has(peer)) || (key && bannedKeys.has(key)));
    },
    forget(sender) {
      limit.forget(sender);
    },
  };
}
