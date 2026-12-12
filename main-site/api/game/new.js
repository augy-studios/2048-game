// POST /api/game/new  { client_key, rules } -> { game_id, seed, started_at }
// Called when a game starts. The seed decides where every tile lands, and
// the start time is the server's; finish checks the game against both.
//
// Network races (js/race.js) use two more shapes of the same call:
//
//   { client_key, rules, race: true }
//     -> { game_id, seed, started_at, race_id }
//     The host opens a race: an ordinary game, plus the id its guests join by.
//   { client_key, rules, race_id }
//     -> { game_id, started_at, race_id }
//     A guest takes a game of its own in that race, on the host's seed. The
//     seed is NOT in the answer: the host's device holds it until the race is
//     over, so a guest cannot look ahead. See _lib/race.js for who may join.

import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { RULES_VERSION } from "../../js/engine.js";
import { clientKey, endpoint, HttpError } from "../_lib/http.js";
import { holdsSeat, planJoin } from "../_lib/race.js";
import { rest, rpc } from "../_lib/supabase.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// A guest's own game in a race, on the host's seed, without telling it the seed.
async function joinRace(key, value) {
  const raceId = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!UUID.test(raceId)) throw new HttpError(400, "bad_race_id");

  const rows = (await rest(`uwu2048_games?race_id=eq.${raceId}&select=id,client_key,seed,started_at&order=started_at.asc,id.asc&limit=8`)) ?? [];
  const plan = planJoin(rows, key, Date.now());
  if (plan.existing) return { game_id: plan.existing.id, started_at: plan.existing.started_at, race_id: raceId };

  const [game] = await rest("uwu2048_games", {
    method: "POST",
    body: { client_key: key, seed: plan.seed, race_id: raceId },
    prefer: "return=representation",
  });

  // Two guests can both have passed the check above. Whoever is not among the
  // first RACE_MAX_PLAYERS now gives the seat back.
  const after = (await rest(`uwu2048_games?race_id=eq.${raceId}&select=id&order=started_at.asc,id.asc&limit=8`)) ?? [];
  if (!holdsSeat(after, game.id)) {
    await rest(`uwu2048_games?id=eq.${game.id}`, { method: "DELETE" });
    throw new HttpError(409, "race_full", "That race is full.");
  }
  return { game_id: game.id, started_at: game.started_at, race_id: raceId };
}

export default endpoint("POST", async ({ body }) => {
  const key = clientKey(body.client_key);
  // A copy of the page from before a rules change, still cached by the
  // service worker: its games would replay differently here.
  if (body.rules !== RULES_VERSION) {
    throw new HttpError(400, "outdated", "This copy of the game is out of date. Reload to update it.");
  }

  if (body.race_id !== undefined) {
    if (body.race !== undefined) throw new HttpError(400, "bad_race");
    return joinRace(key, body.race_id);
  }
  if (body.race !== undefined && typeof body.race !== "boolean") throw new HttpError(400, "bad_race");
  const raceId = body.race === true ? randomUUID() : null;

  const [game] = await rest("uwu2048_games", {
    method: "POST",
    // race_id only goes in for a race, so a solo game works even before
    // migration 003 has been run.
    body: { client_key: key, seed: randomBytes(16).toString("hex"), ...(raceId ? { race_id: raceId } : {}) },
    prefer: "return=representation",
  });

  // Now and then, clear out games nobody added to the leaderboard.
  if (randomInt(50) === 0) rpc("uwu2048_prune", {}).catch((err) => console.warn("prune failed:", err.message));

  return { game_id: game.id, seed: game.seed, started_at: game.started_at, ...(raceId ? { race_id: raceId } : {}) };
});
