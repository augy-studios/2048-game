// Who may join a network race, worked out from the games already in it. Kept
// apart from the database calls in game/new.js so it can be tested alone.
//
// A race is the host's game plus up to RACE_MAX_PLAYERS - 1 guests, all on the
// host's seed. A guest's game is its own row, with its own client_key, so it
// finishes and ranks like any other game; it just never learns the seed.

import { HttpError } from "./http.js";

export const RACE_MAX_PLAYERS = 4;

// A race is joined as it starts. Past this, the host's game is just an old
// game, and a guest joining it could be handed a seed that has been played.
export const RACE_FRESH_MS = 10 * 60 * 1000;

// `rows` are the race's games, oldest first: { id, client_key, seed, started_at }.
// Returns { existing } when this client already has a game in the race (a
// reload asking again gets the same one back), or { seed } for a new game.
export function planJoin(rows, key, now) {
  if (!rows.length) throw new HttpError(404, "no_race", "That race does not exist.");

  const [host] = rows;
  if (now - Date.parse(host.started_at) > RACE_FRESH_MS) {
    throw new HttpError(410, "race_over", "That race started too long ago to join.");
  }

  const mine = rows.find((row) => row.client_key === key);
  if (mine) return { existing: mine };

  if (rows.length >= RACE_MAX_PLAYERS) throw new HttpError(409, "race_full", "That race is full.");
  return { seed: host.seed };
}

// Whether `id` is among the first RACE_MAX_PLAYERS rows. Two guests joining at
// the same moment can both pass planJoin; the one that did not make the cut
// takes its row back out.
export function holdsSeat(rows, id) {
  return rows.slice(0, RACE_MAX_PLAYERS).some((row) => row.id === id);
}
