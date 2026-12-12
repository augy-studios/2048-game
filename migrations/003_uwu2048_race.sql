-- Network races: two to four players on the same seed. Run after 002, and
-- before deploying the site version that starts races: /api/game/new writes
-- the new column when it opens or joins one.
-- Safe to run again.
--
-- race_id ties the games of one race together. The host's game is the first
-- row with it and holds the seed; every other row in the race is a guest's own
-- game (their own client_key) carrying a copy of that same seed, which
-- /api/game/new never hands to a guest. Games outside a race have none.
-- Everything else about a race game, finish, submit, rescoring, is as for any
-- other game.

alter table uwu2048_games add column if not exists race_id uuid;

-- Only race games, which are few: looking one up by its race.
create index if not exists uwu2048_games_race
  on uwu2048_games (race_id)
  where race_id is not null;
