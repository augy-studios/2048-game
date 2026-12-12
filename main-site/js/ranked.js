// Ranked games. A game asks the server for a seed as it starts, so where its
// tiles land is the server's choice; at the end, the server replays the moves
// from that seed before the score can go on the leaderboard. This module does
// both calls, and runs the name form on the end of game screen. A network
// race (js/race.js) gets its seed and its games the same way, and runs the
// same name form on its own results screen: one RankPanel per form.

import { api } from "./api.js";
import { RULES_VERSION } from "./engine.js";
import { openLeaderboard } from "./leaderboard.js";
import { getSettings, saveSettings } from "./settings.js";

const $ = (id) => document.getElementById(id);
const fmt = (n) => Number(n).toLocaleString();

// Refusals that no retry will change. already_finished is not among them:
// it means an earlier try got through, and the game can still be added.
const FINAL = new Set(["implausible", "outdated", "already_submitted", "expired", "not_found", "no_score", "unfinished"]);

function localSeed() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Seeds a player can paste in: the ones this page hands out are 32 hex
// characters, and anything else of this shape plays a game too.
export const SEED_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// A seed for a new game: the server's, which makes the game ranked, or one
// made here when the server cannot be reached, which plays unranked. A seed
// the player pasted is never ranked: they may already know how it goes.
export async function getTicket(pasted = null) {
  if (pasted) return { gameId: null, seed: pasted, unranked: "seed" };
  if (navigator.onLine === false) return { gameId: null, seed: localSeed(), unranked: "offline" };
  try {
    const r = await api.newGame(RULES_VERSION);
    return { gameId: r.game_id, seed: r.seed, unranked: null };
  } catch (err) {
    return { gameId: null, seed: localSeed(), unranked: err.code === "offline" ? "offline" : "unreachable" };
  }
}

// The host's start of a network race: a seed and a game from the server, and
// the race id its guests join by. When the server cannot be reached the race
// plays on a seed made here, unranked for everyone.
export async function getRaceTicket() {
  if (navigator.onLine === false) return { gameId: null, raceId: null, seed: localSeed(), unranked: "offline" };
  try {
    const r = await api.newRace(RULES_VERSION);
    return { gameId: r.game_id, raceId: r.race_id, seed: r.seed, unranked: null };
  } catch (err) {
    return { gameId: null, raceId: null, seed: localSeed(), unranked: err.code === "offline" ? "offline" : "unreachable" };
  }
}

// A guest's game in the host's race. The server keeps the seed from the guest;
// what comes back is only the guest's own game.
export async function joinRaceTicket(raceId) {
  if (!raceId) return { gameId: null, unranked: "unreachable" };
  if (navigator.onLine === false) return { gameId: null, unranked: "offline" };
  try {
    const r = await api.joinRace(RULES_VERSION, raceId);
    return { gameId: r.game_id, unranked: null };
  } catch (err) {
    return { gameId: null, unranked: err.code === "offline" ? "offline" : "unreachable" };
  }
}

// The name form under a finished game, on the end of game screen or a race's
// results. `ids` names its elements; every panel keeps its own state.
export class RankPanel {
  constructor(ids) {
    this.ids = ids;
    // The game on the panel, and a callback that stores it.
    this.current = null;
  }

  el(name) {
    return $(this.ids[name]);
  }

  say(text) {
    this.el("msg").textContent = text;
  }

  showForm(visible) {
    this.el("form").hidden = !visible;
    this.el("submit").disabled = false;
  }

  hide() {
    this.current = null;
    this.el("area").hidden = true;
  }

  // Sends the moves once. A dropped connection may be retried; the server's
  // refusals stand.
  async finish({ game, save }) {
    if (game.rank.finished) return;
    try {
      await api.finish(game.gameId, {
        rules: RULES_VERSION,
        score: game.stats.score,
        top_tile: game.stats.top_tile,
        log: game.moves,
        marks: game.marks,
      });
    } catch (err) {
      if (err.code !== "already_finished") throw err;
    }
    game.rank.finished = true;
    save();
  }

  // Called when a game ends, and again when a page opens on a game that had.
  // `game` is the saved game from js/game.js, or a race's equivalent; `save`
  // stores it after a change. `game.unrankedNote`, when set, is the reason a
  // game with an id still cannot be ranked (a race stopped early).
  async rank(game, save) {
    const entry = { game, save };
    this.current = entry;

    const prefs = getSettings();
    this.el("area").hidden = false;
    this.el("name").value = prefs.name ?? "";
    this.showForm(false);
    this.say("");

    if (game.assisted) {
      this.say("Autoplay was used in this game, so it is not ranked.");
      return;
    }
    if (game.undone) {
      this.say("A move was undone in this game, so it is not ranked.");
      return;
    }
    if (!game.gameId) {
      this.say(
        game.unranked === "seed"
          ? "Played from a pasted seed, so this game is not ranked."
          : game.unranked === "offline"
            ? "Played offline, so this game is not ranked."
            : "The leaderboard was out of reach when this game started, so it is not ranked."
      );
      return;
    }
    if (game.unrankedNote) {
      this.say(game.unrankedNote);
      return;
    }
    if (game.rank.submitted) {
      this.say(`Added as ${game.rank.submitted}.`);
      return;
    }
    if (game.stats.score <= 0) {
      this.say("Score some points to go on the leaderboard.");
      return;
    }

    try {
      await this.finish(entry);
    } catch (err) {
      if (entry !== this.current) return;
      if (FINAL.has(err.code)) {
        this.say(err.message || "This game could not be ranked.");
        return;
      }
      // Lost the connection at the last moment: offer the form, and submitting
      // sends the moves again first.
    }
    if (entry !== this.current) return;

    if (prefs.auto_submit && prefs.name) this.submitAs(entry, prefs.name, true);
    else this.showForm(true);
  }

  // Adds the game under a name, typed or saved. Any name that goes through
  // becomes the saved one.
  async submitAs(entry, name, auto = false) {
    const { game, save } = entry;
    this.showForm(!auto);
    this.el("submit").disabled = true;
    this.say(auto ? `Adding as ${name}.` : "");
    try {
      await this.finish(entry);
      const r = await api.submit(game.gameId, name);
      saveSettings({ name: r.name });
      game.rank.submitted = r.name;
      save();
      if (entry !== this.current) return;
      const games = r.games === 1 ? "1 game" : `${fmt(r.games)} games`;
      this.say(
        `Added as ${r.name}. Best score ${fmt(r.best_score)}, ranked ${r.rank}. ` +
          `Total ${fmt(r.total)} over ${games}, ranked ${r.total_rank}.`
      );
      this.showForm(false);
    } catch (err) {
      if (entry !== this.current) return;
      if (err.code === "offline") this.say("No connection. Try again once you are back online.");
      else if (auto && err.status === 400) this.say("Your saved name was refused, so this game was not added. Change it in Settings.");
      else if (auto && !FINAL.has(err.code)) this.say("This game could not be added automatically. Try the button.");
      else this.say(err.message || "That did not go through. Try again in a moment.");
      this.showForm(!FINAL.has(err.code));
    }
  }

  // Wires the form and the leaderboard button, once.
  init() {
    this.el("form").addEventListener("submit", (event) => {
      event.preventDefault();
      const name = this.el("name").value.trim();
      if (!name) {
        this.say("Enter a name.");
        this.el("name").focus();
        return;
      }
      if (this.current) this.submitAs(this.current, name);
    });
    this.el("board").addEventListener("click", () => openLeaderboard());
  }
}

// The end of game screen's form.
const solo = new RankPanel({
  area: "rankArea",
  form: "submitForm",
  name: "nameInput",
  submit: "submitBtn",
  msg: "rankMsg",
  board: "overlayBoardBtn",
});

export const hideRank = () => solo.hide();
export const rankGame = (game, save) => solo.rank(game, save);

export function initRanked() {
  solo.init();
}
