-- Skill for online matches: how this browser ranks among everyone's ranked
-- games. Run after 004. Safe to run again. Until it is applied, matchmaking
-- still works: api/_lib/skill.js treats a failing call as "unrated".
--
-- A player's measure is the mean of their best three ranked scores (fewer if
-- they have fewer), taken over games that were submitted to the leaderboard
-- under their client_key. The result is their percentile among every such
-- player: the share of the other players they beat, a tie counting half.
-- 1 is the best, 0 the worst. Null when the player has no submitted game, or
-- is the only player with one.

create or replace function uwu2048_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with ranked as (
    select
      g.client_key,
      g.score,
      row_number() over (partition by g.client_key order by g.score desc) as n
    from uwu2048_games g
    join uwu2048_leaderboard l on l.game_id = g.id
    where g.submitted
  ),
  players as (
    select client_key, avg(score)::float8 as measure
    from ranked
    where n <= 3
    group by client_key
  ),
  me as (
    select measure from players where client_key = p_client_key
  )
  select case
    when (select count(*) from me) = 0 or (select count(*) from players) < 2 then null
    else (
      (select count(*) from players p, me where p.client_key <> p_client_key and p.measure < me.measure)
      + 0.5 * (select count(*) from players p, me where p.client_key <> p_client_key and p.measure = me.measure)
    ) / ((select count(*) from players) - 1)
  end::real;
$$;

revoke all on function uwu2048_match_skill(text) from public, anon, authenticated;
grant execute on function uwu2048_match_skill(text) to service_role;
