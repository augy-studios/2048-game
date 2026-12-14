// How good a player is, for pairing online matches (api/match.js): a
// percentile from 0 (worst) to 1 (best) of this browser's own ranked games,
// or null when it has none. Worked out in SQL (uwu2048_match_skill in
// migrations/005_uwu2048_match_skill.sql) from the games tied to this
// client_key; nothing the browser sends is trusted. Until that migration is
// applied the call fails and the player simply searches unrated.

import { rpc } from "./supabase.js";

export async function skillFor(clientKey) {
  try {
    const value = await rpc("uwu2048_match_skill", { p_client_key: clientKey });
    const n = typeof value === "number" ? value : Number(value);
    return value === null || value === undefined || !Number.isFinite(n) ? null : Math.min(1, Math.max(0, n));
  } catch (err) {
    console.warn("match skill unavailable:", err.message);
    return null;
  }
}
