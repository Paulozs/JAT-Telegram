-- ============================================================
-- JAT · initial schema
-- Rule: the bot NEVER sets applications.status directly.
-- Status is always derived from the latest event (via triggers).
-- ============================================================


-- ---------- 1. APPLICATIONS: one row per job application ----------
create table public.applications (
  id                bigint generated always as identity primary key,  -- short number, fits in button data
  telegram_user_id  bigint not null,                                  -- whose data (decision 1A)
  company           text   not null check (length(trim(company)) > 0),
  role_title        text   not null check (length(trim(role_title)) > 0),
  job_url           text,
  description       text,                                             -- full job description
  source            text check (source in ('linkedin','mycareersfuture','referral','other')),
  resume_version    text,
  portfolio_version text,
  status            text not null default 'applied'
                    check (status in ('applied','replied','interviewing','offered',
                                      'accepted','rejected','withdrawn','ghosted')),  -- decision 2B
  notes             text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index applications_user_status_idx
  on public.applications (telegram_user_id, status);                 -- fast "my active ones"


-- ---------- 2. EVENTS: the history, many per application ----------
create table public.application_events (
  id             bigint generated always as identity primary key,
  application_id bigint not null
                 references public.applications(id) on delete cascade,  -- delete app → its events go too
  type           text not null
                 check (type in ('applied','replied','interview','offer',
                                 'accepted','rejected','withdrawn','ghosted')),
  occurred_on    date not null
                 default (now() at time zone 'Asia/Singapore')::date,  -- today in SG, not UTC
  notes          text,                                                  -- offer details, interview notes
  created_at     timestamptz not null default now()
);

create index application_events_latest_idx
  on public.application_events (application_id, occurred_on desc, id desc);


-- ---------- 3. BOT SESSIONS: the bot's short-term memory ----------
create table public.bot_sessions (
  chat_id         bigint primary key,
  step            text not null,                     -- e.g. 'await_company'
  draft           jsonb not null default '{}'::jsonb, -- half-filled application
  card_message_id bigint,                            -- the card we keep editing
  updated_at      timestamptz not null default now()
);


-- ---------- 4. HELPER: event type → status ----------
create or replace function public.status_for_event(event_type text)
returns text
language sql immutable
set search_path = ''
as $$
  select case event_type
    when 'interview' then 'interviewing'
    when 'offer'     then 'offered'
    else event_type                       -- all others have the same name
  end;
$$;


-- ---------- 5. TRIGGER A: new application → log its 'applied' event ----------
create or replace function public.trg_log_applied_event()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  insert into public.application_events (application_id, type)
  values (new.id, 'applied');
  return null;                            -- "after" triggers ignore the return value
end;
$$;

create trigger log_applied_event
after insert on public.applications
for each row execute function public.trg_log_applied_event();


-- ---------- 6. TRIGGER B: any event change → recalculate status ----------
create or replace function public.trg_recalc_status()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  app_id      bigint;
  latest_type text;
begin
  -- which application changed? (on DELETE only OLD exists)
  if tg_op = 'DELETE' then
    app_id := old.application_id;
  else
    app_id := new.application_id;
  end if;

  -- find the latest remaining event (by date, then by entry order)
  select e.type into latest_type
  from public.application_events e
  where e.application_id = app_id
  order by e.occurred_on desc, e.id desc
  limit 1;

  -- set status from it; no events left → fall back to 'applied'
  update public.applications
  set status = coalesce(public.status_for_event(latest_type), 'applied')
  where id = app_id;

  return null;
end;
$$;

create trigger recalc_status
after insert or update or delete on public.application_events
for each row execute function public.trg_recalc_status();


-- ---------- 7. TRIGGER C: any edit to an application → stamp updated_at ----------
create or replace function public.trg_set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;                             -- "before" triggers: return the row to save
end;
$$;

create trigger set_updated_at
before update on public.applications
for each row execute function public.trg_set_updated_at();


-- ---------- 8. LOCK THE TABLES ----------
-- Row Level Security on with NO policies = nobody can read or write
-- through the public API keys. Only the bot's server-side admin key can.
alter table public.applications       enable row level security;
alter table public.application_events enable row level security;
alter table public.bot_sessions       enable row level security;