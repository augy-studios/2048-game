# main-site

The 2048 Game PWA and its leaderboard API, one Vercel project. Plain HTML,
CSS and ES modules; no build step.

## Files

| Path | What it does |
| --- | --- |
| `index.html` | The page: the board, the end of game screen, and the leaderboard, settings, theme and new game dialogs. |
| `style.css` | The uwuapps theme (copied from `docs/uwuapps-theme.md` unchanged), then the game. |
| `liquid-glass.css`, `js/glass-page.js`, `js/glass-blobs.js` | The liquid glass, copied unchanged from `docs/liquid-glass-spec.md`. |
| `js/glass.js` | What is liquid glass here. |
| `sw.js` | Offline support. Precaches the whole page; the update bar asks before a new version takes over. |
| `js/engine.js` | The rules: sliding, merging, the seeded tile generator, replaying a game. Shared with the API, so a score is only ever worked out one way. |
| `js/game.js` | The board on the page: drawing and animation, keys and swipes, the win and end screens, and saving the game in progress. |
| `js/ranked.js` | Asks for a seed as a game starts, and sends the moves when it ends. Runs the name form, for the end of game screen and for a race's results. |
| `js/net.js` | Pairing over PeerJS, from `docs/STUN-p2p-spec.md`, with the TURN fallback of `docs/CFTURN-p2p-spec.md`. |
| `js/race.js` | Network races on top of `net.js`: the lobby, hosting, joining, the messages, and the race screen. |
| `js/racecore.js` | The host's side of a race with no page attached: every board, the pace gap, and the checks every message from another device goes through. |
| `js/boardview.js` | A board drawn from a list of tiles, for your board in a race and everyone else's small ones. |
| `js/qr.js` | QR encoder for the join link, from uwuPromptr, so it works offline. |
| `js/autoplay.js`, `js/autoplay-worker.js` | An expectimax player that keeps the highest tile in the top left, run off the page's thread. |
| `js/leaderboard.js`, `js/settings.js` | The leaderboard and settings dialogs. |
| `js/theme.js`, `js/icons.js`, `js/ui.js` | The theme system, inline SVG icons, and modal helpers, as in `docs/uwuapps-theme.md`. |
| `js/update-bar.js` | Registers the service worker and runs the update bar, as in `docs/update-bar-spec.md`. |
| `js/app.js` | Wires it all together. |
| `api/` | Vercel functions: the leaderboard API and `api/turn.js`, the relay credentials. `api/_lib/` is not routed. |

Local storage keys all start `uwu2048.`: the theme, the settings, the game in
progress, the best score, a random client key that ties this browser to its
own games, and, for races, a random id that keeps a seat across a reload, the
last code joined, the code hosted and the name used in a race.

## Liquid glass

The dialogs, the chat button and the chat panel are liquid glass, to
`docs/liquid-glass-spec.md` at the repo root: they bend the page behind them
in Chromium, and are frosted with lit edges elsewhere. The scores, the board
and the panels are content, so they stay plain. Graphics Low in Settings
brings back the plain frosted glass.

## Playing

A new tile after every move that moves something, a 2 nine times in ten and
otherwise a 4. Reaching 2048 offers to keep going or end the game there.

Scoring scales with the tile: a merge scores the new tile's value times its
tier, its power of two (`mergePoints` in `js/engine.js`). Making a 4 scores 8,
a 64 scores 384, a 2048 scores 22,528 and a 65536 scores 1,048,576, so one big
game is worth far more than many small ones. Standard 2048 scores the value
alone; this is `RULES_VERSION` 2, and games saved under version 1 load and
carry on with their score worked out again. The game in progress is saved after every move, so a reload, a
closed tab or the update bar's Reload picks up where it was.

### Replays

A finished game can be watched back from the end of game screen: every move
played out on the board, with the move number, its direction and the score at
that point. Play and pause, step back and forward a move, jump to the start or
end, drag to any move, or speed it up to 8 times (Space, the arrow keys, Home,
End and Esc do the same). Every position is worked out when the replay opens,
so stepping back is instant. Only a finished game: mid game it would show
where the next tiles land.

### Rescoring

When the scoring changes, games already played change with it. The game in
progress and the best score in this browser keep their seed and moves, and
are replayed under the new rules when the page loads. Every finished game on
the server keeps its moves and the `RULES_VERSION` it was scored under, and
`api/_lib/rescore.js` replays the out of date ones before the leaderboard is
read or a game is submitted, so the boards stay on one scale. Games finished
before `migrations/002_uwu2048_rescore.sql` have no stored moves and keep the
score they had.

### Seeds

Every game has a seed, which decides where each new tile lands. It shows on
the end of game screen with a Copy button, and not before: mid game it would
let another tab try moves ahead and see what comes. New game takes an
optional seed, up to 64 letters, numbers, hyphens and underscores, so a
copied seed plays the same game again (the same moves bring the same tiles)
and a typed one like `hello` works too. A game from a pasted seed is never
ranked, since its player may already know how it goes.

Swipes are read on the board only, which has `touch-action: none`, and the
page sets `overscroll-behavior: none`, so a swipe never scrolls, pulls to
refresh or navigates back.

## Network races

Two to four devices, one host and up to three guests, play **the same seed**
at once, each on their own board. The people button in the top bar opens the
panel: Host a race, or Join with a code. A join link is `/join?id=CODE`
(`vercel.json` rewrites `/join` to the page), which opens the panel with the
code filled in and joins at once; so does `/?id=CODE`. The solo game in
progress is not touched: it is saved after every move as always, the race
takes over the screen, and leaving it brings the game back as it was.

**The race.** The host shows the code in large type, the link and a centred QR
code with its white quiet zone, and the players who have joined; Start needs
at least two. Everyone then plays on their own board with the standard rules
and sees the others' boards and scores live. Reaching 2048 does not end a
race. A game ends when it has no moves left, or when its player presses Stop
(twice, so a slip does not end it). When every board has ended, the standings
show, highest score first (ties to the higher tile, then fewer moves), with
the seed, and the host can start a **Rematch** on a new seed or go back to the
lobby for more players. A guest that reloads or drops mid race comes back to
its own board with the same code (a host that reloads returns to its lobby on
the same code, but its race is lost); a guest silent for 6 seconds is dropped, and
a board whose player has gone does not hold the race up.

**The host runs every board**, strictly as `docs/STUN-p2p-spec.md` describes.
A guest sends `input` (a direction); the host plays it with `js/engine.js`,
the same rules the API replays games with, if it moves anything, and sends
each guest a full snapshot on every change and 20 times a second: its own
board, score and top tile, and everybody else's. Snapshots carry the host's
time, and a guest that hears nothing for 2 seconds says the link looks stale.
Guests `ping` once a second, and the host drops one it has not heard from. A
guest shows a move only once a snapshot has it; it slides the tiles when the
snapshot is exactly one move on, and redraws otherwise. Every message is
checked against an allowlist of types and clamped before it is believed
(`js/racecore.js`), and names are only ever drawn as text. The host plays
queued directions at most once every 110 ms per board, so a burst of inputs
after a wifi stall waits its turn instead of failing the pace check below.

**The seed stays on the host.** A guest is not sent it until the race is over,
so it cannot look ahead. At the end each guest gets its own moves and pace
marks in one message, and the page checks that they replay to its score
before offering them for ranking.

**Pairing** is per `docs/STUN-p2p-spec.md` and `docs/CFTURN-p2p-spec.md`.
PeerJS loads from cdnjs only when somebody hosts or joins, and is never
cached. Codes are six characters, and a guest that reloads rejoins the same
seat (its stable id travels in the connection's metadata). Leaving on purpose
sends `bye`; with nobody left in the lobby the code is retired for a new one.
Opening a second host tab on the same code gets a fresh code, once.

**Direct first, relay second.** A guest first tries for 15 seconds with STUN
only, which works on the same wifi or a hotspot. If that cannot reach the
host, it fetches TURN credentials from `/api/turn` and tries once more, for
20 seconds, with Cloudflare's relay added. The screen says "Trying another
route." meanwhile, and never shows the failure in between. After 5 seconds of
a slow direct attempt the credentials are fetched ahead. A code that needed
the relay is remembered for the tab (sessionStorage), so a reconnect goes
straight to it. If the credentials cannot be had (403, 429, 503, offline),
the guest shows the same "could not reach" message as without the relay. A
wrong code or a broker error never touches the relay. The host is unchanged
and stays STUN only; a relayed guest shows "Connected via relay." once
connected.

The relay carries DTLS encrypted packets: Cloudflare sees both IP addresses
and how much passes, never the moves. Credentials live only in memory, never
in storage. No TURN URL is in the site's files; `scripts/check-turn.mjs`
fails if one appears. A snapshot of a race of four is about 1 KB, so 20 a
second is roughly 20 KB/s to each guest, in line with the relay budget in the
root README.

To test the relay on purpose, open the console on the guest and run
`(await import("/js/race.js")).join("CODE", { forceRelay: true })`, then
check the selected pair in `chrome://webrtc-internals` or `about:webrtc`: it
should have a `relay` candidate.

### Ranked races

Each player's own game can go on the leaderboard like a solo one, under the
same anti-cheat:

1. The host starts a race by asking `POST /api/game/new` with `race: true`.
   The server makes a game with a seed, as for a solo game, plus a race id,
   and returns both.
2. Each guest calls the same endpoint with `race_id`. The server makes a game
   of its own for that guest (its own `client_key`) carrying the **same seed**,
   and returns only that game's id. The seed is never in the reply. A race can
   be joined for 10 minutes after the host opened it, by at most four games,
   and asking twice from one browser returns the same game. The host waits up
   to 5 seconds for its guests to get theirs, so every game's clock starts at
   about the same time.
3. The host records each board's moves, and the time every 50 moves (the pace
   marks), as it plays them. At the end it sends each guest its own, with the
   seed.
4. Each player calls `POST /api/game/finish` with their own `game_id` and
   `client_key`, exactly like a solo game, and may then add the score under a
   name through the same form (and the same Settings option to add games
   automatically). The server replays the moves from the seed, checks the
   score, the top tile, the moves and the pace, as for any game.

**Stop.** The server's ended game rule is unchanged: no moves left, or 2048
reached and the player stops. A race game that ends by having no moves
passes. One stopped with moves left and below 2048 would be refused as
unfinished, so the race says so and does not offer it for ranking; stopped
with a 2048 on the board it can be ranked.

If the server cannot be reached when the race starts, the host plays it on a
seed made on its own device, nobody is ranked, and the race screen says so,
as for a solo game started offline. A guest whose own game could not be had
plays on unranked in the same way.

**What this does and does not prove.** Everything a solo game proves still
holds for a race game: the tiles come from a server-made seed, the log
replays to the claimed score, no move is a no-op, and the pace fits a human.
What is weaker is who holds the seed: **during the race the host's device has
it**, and so can look ahead on its own board (a script on the host can try
moves and see where tiles will land), and a modified host could play a guest's
board differently from what the guest pressed. A guest never has the seed, so
cannot cheat that way. Each game on the board is one the server replayed, but
a race is a game between people who trust the host, and a host playing alone
or with friends it controls is no better than a solo player who reads the seed
from their own storage, which solo games already allow. The `race_id` column
on `uwu2048_games` (`migrations/003_uwu2048_race.sql`) marks race games, so
they can be told apart or left off a board if that ever matters.

## Online matches

"Find a match" in the race panel pairs strangers who are searching too. The
searcher picks a size (2 to 4); only players who chose the same size are
matched. A search polls `POST /api/match` about every two seconds, into one
queue shared by every uwugames app (`migrations/004_uwugames_matchmaking.sql`).
Skill comes first: each browser's skill is a percentile (0 to 1) of its own
submitted leaderboard games under its `client_key`, the mean of its best three
scores against every other player's, worked out on the server by
`uwu2048_match_skill` (`migrations/005_uwu2048_match_skill.sql`, `api/_lib/skill.js`).
No history means unrated, treated as 0.5, and so does a skill function that is
not applied yet. The window starts at plus or minus 0.1 and widens until, after
30 seconds, anyone matches. The longest waiting player hosts and their options
apply; the others join the host's code over the usual pairing, and the match
is an ordinary ranked race. The host starts when the match is full, or after
30 seconds with at least two players, and stops if nobody joins.
Display names are the last leaderboard name used.

Run both migrations (004, then 005) in the Supabase SQL editor. Add a Vercel
Firewall rule: Request Path equals `/api/match`, rate limit keyed by IP, 120
requests per 60 seconds, action Deny (429).

A reload during a match reopens it as an ordinary party. The tab remembers the
match in sessionStorage for 15 minutes (`uwu2048.onlineMatch`). The host hosts
again on the same code (the stored personal host code is left alone), shows
"Reopened your online match", and starts the race by hand; guests rejoin the
code, retrying every 2 seconds for up to 20 seconds while the host reloads.
Nothing searches again. A host's race in progress is lost, as for any host.

## Live chat

Network races have peer to peer chat (js/chat.js, js/chathost.js, js/chat-core.js):
140 characters, the GFTV word filter, quick reactions, mute, a chat off switch
in Settings, a host enforced rate limit of 3 messages per 5 seconds, and the
host can remove a player. Messages go through the race connection only, are
relayed by the host and are never stored.

## API

All JSON. `client_key` is the random id from local storage; a game is only
visible to the key that started it.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /api/game/new` | `client_key, rules` | `game_id, seed, started_at` |
| `POST /api/game/new` | `client_key, rules, race: true`, a host opening a race | `game_id, seed, started_at, race_id` |
| `POST /api/game/new` | `client_key, rules, race_id`, a guest joining one | `game_id, started_at, race_id`, and **no seed** |
| `POST /api/game/finish` | `game_id, client_key, rules, score, top_tile, log, marks` | `game_id, score, top_tile, moves` |
| `POST /api/leaderboard/submit` | `game_id, name` | `name, rank, best_score, total, games, total_rank` |
| `POST /api/leaderboard/name` | `name` | `name`, cleaned, or a `400` saying why not |
| `GET /api/leaderboard` | `?board=best` (default) or `?board=total` | `board, entries`, cached 30 s |
| `POST /api/turn` | `{}` | `iceServers, ttl`: Cloudflare TURN credentials for 4 hours |

Errors are `{ "error": code, "message"? }`: `400` bad input or an out of date
copy of the game (`outdated`), `404` no such game, `409` already finished or
submitted, `410` too old, `422` a game that does not check out
(`implausible`). Joining a race adds `404` `no_race`, `409` `race_full` and
`410` `race_over` (more than 10 minutes since the host opened it).

`/api/turn` answers only pages on this same site, plus any origin listed in
`TURN_ALLOWED_ORIGINS`, and `403` to anything else. It answers `503` when
switched off or not configured, and `502` when Cloudflare fails. It does not
need Supabase. Its rate limit, 30 an address per minute, is a Vercel Firewall
rule, set in the dashboard rather than in code: see the root README.

### Anti-cheat

The game runs in the browser, so a finished game is a claim. `finish` checks
it (`api/_lib/check.js`):

- **Seeded tiles.** `new` hands out a random seed, and every tile's cell and
  value come from it. `log` is the moves as a string of `U D L R`; the server
  replays them from the seed and gets the one board and score they lead to. A
  claimed score or top tile that differs is refused, and nobody can choose
  where their tiles land.
- **Real moves only.** A move that would not have moved anything is never
  recorded by the page, so one in the log is refused.
- **An ended game.** No moves left, or 2048 reached and the player chose to
  stop. A race game ended by Stop below 2048 is not offered for ranking.
- **Pace.** The page notes the time every 50 moves (`marks`). No 50 may take
  under 5 seconds, and the whole game may not have more moves than 10 a second
  allows since `new`, by the server's clock.

Races use the same checks; see Ranked races above for what a shared seed
changes. `finish` stores `log` and the rules version with the game, for rescoring.

A game is finished once, `submit` reads its score from the game row and never
from the request, and a game goes on the board once, within an hour of
finishing. A game started offline, while the API could not be reached, or
from a pasted seed has no seed from the server and plays unranked. The seed a
ranked game is played with is in the page's own storage, so this cannot stop
a script that reads it and looks ahead, or one that plays at human speed.

### Leaderboards

Two boards over the same submissions, one row per name, names compared
case-insensitively and checked by `api/_lib/names.js` (shared with the other
uwuapps games):

| Board | Entries | Ranked by |
| --- | --- | --- |
| `best` | `{ rank, name, score, top_tile }` | the name's single best game; ties to whoever got it first |
| `total` | `{ rank, name, total, games }` | every submitted game added up; ties to fewer games, then whoever got there first |

## Running locally

`vercel dev` from this directory, with a `.env` copied from `.env.example`.
Serving the folder with any static server works too, and games then play
unranked because `/api/` is missing; a static server has no `/join` either,
so a join link is `/?id=CODE` there. Races need PeerJS's broker and the cdnjs
copy of the library, so they need a connection even on localhost.

Note: the `/api` folder is Vercel serverless functions. They import
`js/engine.js`, which Vercel bundles with them.

## Environment variables (Vercel)

Documented in `.env.example`. `.vercelignore` keeps every env file out of
deployments, since anything in this directory would otherwise be served.

| Variable | What it is |
| --- | --- |
| `SUPABASE_URL` | The shared uwuapps project. |
| `SUPABASE_SERVICE_KEY` | Service role key. Server side only, never sent to a browser. |
| `CF_TURN_KEY_ID` | Cloudflare TURN key ID. Without it, network races stay STUN only. |
| `CF_TURN_API_TOKEN` | That key's API token. Server side only, never sent to a browser. |
| `TURN_ALLOWED_ORIGINS` | Optional. Extra origins allowed to use `/api/turn`, comma separated. |
| `TURN_DISABLED` | Optional. Any value switches the relay off, after a redeploy. |
