# 2048 Game

2048 for phones and computers at [2048.uwuapps.org](https://2048.uwuapps.org/),
on the uwuapps theme. Swipe or use the arrow keys, pick up a game where you
left it, climb the best score and total points leaderboards, and keep playing
offline.

Race two to four friends over the network: everyone plays the same game on
their own device, and each finished game can go on the leaderboard.

## What runs where

| What | Where |
| --- | --- |
| `main-site/`, the PWA and its leaderboard API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `uwu2048_*` tables | The shared uwuapps Supabase project |
| Network races | Browser to browser over WebRTC. PeerJS's public broker introduces the devices. When a guest cannot reach the host directly, it retries through Cloudflare's TURN relay, with short-lived credentials from `main-site/api/turn.js` |
| Relay credentials | Cloudflare Realtime TURN, key `CF_TURN_KEY_ID` |

There is nothing on the VPS.

**Privacy.** PeerJS's broker sees both devices' IP addresses while it pairs
them, and anyone in a race sees the others' public IP addresses, as in any
direct connection. When the relay is used, Cloudflare also sees the IP
addresses and how much traffic passes, never the moves: the data channel is
DTLS encrypted end to end. The race's seed and every board's moves stay on
the players' devices and the leaderboard's own database.

## Layout

```text
README.md
docs/            the specs this is built to
migrations/      SQL to run in the Supabase SQL editor, in number order
scripts/         pre-deploy checks and tests
main-site/       the site Vercel deploys, including api/
```

`docs/` holds the specs this is built to: `uwuapps-theme.md`,
`uwuapps-retrofit-time-mode.md`, `update-bar-spec.md`, `STUN-p2p-spec.md` and
`CFTURN-p2p-spec.md`, the relay fallback on top of the STUN one, and
`liquid-glass-spec.md`, how the liquid glass works.
`main-site/README.md` covers the app itself: playing, races, anti-cheat and
the API.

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

Every network race has live chat, in the lobby and during play. It is peer to
peer only: a message goes over the race's own connection, relayed by the host,
and is never sent to or stored on a server. It is gone when the race ends.

- Text up to 140 characters, run through the GFTV word filter (the same lists
  as links.gftv.asia) and with links masked, plus one-tap quick reactions. Only
  the host cleans, so a modified guest cannot skip the filter for anyone else.
- The host rate limits each player to 3 messages in 5 seconds; a faster sender
  is told to slow down.
- Mute a player (this device, this session) from the chat panel. Turn chat off
  in Settings or from the panel: no button, nothing sent, incoming chat
  dropped (the host still relays for the others).
- The host can remove a player from the lobby list or the chat panel. The player
  is told, and neither its connection nor its saved id is let back in until the
  host leaves.
- Kicks also use a hidden random per-browser id, so a reload does not get round
  them. The id is not the leaderboard key and never leaves the game connection.

## First setup

1. **Supabase.** In the SQL editor of the shared uwuapps project, run each
   file in `migrations/` once, in number order. Each is safe to run again.
   Never edit one that has been run; every change is a new numbered file. Run
   a new file before deploying the code that needs it (`003` before the first
   race). Every table is `uwu2048_` prefixed, with row level security on and
   no policies, so only the service role key can read or write.
2. **Vercel.** Root directory `main-site`. Set the variables in
   `main-site/.env.example`: `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`, and
   for the relay `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` (a key made under
   **Realtime > TURN Server** in the Cloudflare dashboard; best as team-level
   shared variables linked to each project).
3. **The relay's rate limit.** In the Vercel project, **Firewall > Configure >
   New rule**. If Request Path equals `/api/turn`, then Rate Limit, keyed by
   IP, 30 requests per 60 seconds, action Deny (429). This is the relay's cost
   guard.
4. Add the domain `2048.uwuapps.org` to the Vercel project.
5. Deploy.

Without the Supabase variables the page still plays; games just are not
ranked. Without the Cloudflare ones, `/api/turn` answers 503 and network
races stay STUN only: they work on the same wifi, or with a hotspot from one
of the devices, and often across networks, but not always.

## The relay: cost and emergency stop

Cloudflare bills relayed data sent to clients: the first 1,000 GB a month is
free, then $0.05 per GB. Only guests whose direct path failed use it, at about
80 MB per relayed guest-hour. Watch usage under **Realtime** in the
Cloudflare dashboard. To switch the relay off, fastest first:

1. Delete or regenerate the TURN key in the Cloudflare dashboard. Immediate.
   To turn it back on, make a new key, update `CF_TURN_KEY_ID` and
   `CF_TURN_API_TOKEN` in Vercel, and redeploy.
2. Set `TURN_DISABLED` to any value in Vercel and redeploy. Keeps the key.
   Remove it and redeploy to turn the relay back on.

Either way races fall back to STUN only. Credentials already handed out keep
working until their 4 hour TTL ends, unless the key is deleted.

## Every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it nobody is offered the
   update, however much else changed.
2. Run the checks:

```sh
node scripts/check.mjs        # the worker only activates when asked and never
                              # caches /api/, everything is precached, the
                              # replay check, tile contrast, no em dashes
node scripts/check-turn.mjs   # no TURN URL or credential in the site
node scripts/test-race.mjs    # races: boards, messages, and the API's seed rules
node scripts/test-match.mjs   # online matches: the API's validation and skill
```

`check.mjs` fails if the service worker could take over without asking, a file
is missing from the offline cache, the replay check stops matching the game, a
tile's number drops under 4.5:1, or an em dash turns up.

If a change alters how games play out or score (odds, the seeded generator,
the order tiles appear in, the points), bump `RULES_VERSION` in
`main-site/js/engine.js` as well. The server then refuses games from older
cached copies instead of replaying them wrongly. If tiles would land
differently, raise `SAVES_FROM` to match too, or saved games will not load.
