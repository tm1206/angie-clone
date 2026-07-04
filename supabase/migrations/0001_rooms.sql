-- Rooms are the only persistent state in the app. Everything realtime
-- (presence, ready state, countdown, frames) lives in ephemeral Realtime
-- channels and never touches the database.

create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '24 hours'
);

-- RLS is enabled with deliberately NO policies, and direct grants are
-- revoked: the anon key cannot select/insert/update/delete this table at
-- all. Every access goes through the SECURITY DEFINER functions below,
-- which only support point lookups — so room ids can never be enumerated
-- even though the client talks to Postgres directly.
alter table public.rooms enable row level security;
revoke all on public.rooms from anon, authenticated;

-- create_room: id is generated server-side (client input is never trusted
-- for it), creation is globally throttled as a cheap brute-force/abuse
-- brake, and expired rooms are garbage-collected opportunistically since
-- the free tier has no cron.
create or replace function public.create_room()
returns table (id uuid, expires_at timestamptz)
language plpgsql
security definer
set search_path = public
as $$
declare
  recent int;
begin
  select count(*) into recent
  from rooms
  where created_at > now() - interval '1 minute';

  if recent >= 30 then
    raise exception 'rate_limited';
  end if;

  delete from rooms where rooms.expires_at < now() - interval '1 day';

  return query
  insert into rooms default values
  returning rooms.id, rooms.expires_at;
end;
$$;

-- get_room: point lookup only; returns nothing for expired rooms so the
-- client cannot distinguish "expired" from "never existed".
create or replace function public.get_room(p_id uuid)
returns table (id uuid, expires_at timestamptz)
language sql
security definer
set search_path = public
stable
as $$
  select id, expires_at
  from rooms
  where id = p_id and expires_at > now();
$$;

revoke all on function public.create_room() from public;
revoke all on function public.get_room(uuid) from public;
grant execute on function public.create_room() to anon, authenticated;
grant execute on function public.get_room(uuid) to anon, authenticated;
