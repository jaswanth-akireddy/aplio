-- Application tracking: when each job was applied to, follow-up reminders, private notes,
-- a status history, and fields filled by "Import from link".
-- Additive only: no existing column, value or policy changes, so the tailoring run
-- (queued -> generating -> ready, see TAILORING.md) works exactly as before.

alter table public.jobs
  add column if not exists applied_at        timestamptz,
  add column if not exists status_changed_at timestamptz,
  add column if not exists follow_up_on      date,
  add column if not exists my_notes          text,   -- private notes; never used for tailoring
  add column if not exists location          text,
  add column if not exists experience        text,   -- e.g. "3+ years", read from the posting
  add column if not exists source            text;   -- e.g. linkedin, greenhouse, workday

-- One row per status change a person cares about (not the tailoring steps).
create table if not exists public.job_events (
  id      bigint generated always as identity primary key,
  job_id  uuid not null references public.jobs(id) on delete cascade,
  person  text not null,
  status  text not null,
  at      timestamptz not null default now()
);
create index if not exists job_events_job_id_idx on public.job_events (job_id, at);
alter table public.job_events enable row level security;
drop policy if exists own_rows on public.job_events;
create policy own_rows on public.job_events for select to authenticated
  using (person = (select public.current_person()));
grant select on public.job_events to authenticated;

-- Stamp dates when the status changes. Marking a job applied sets the applied date (unless one
-- was given) and a follow-up reminder a week later (unless one was given).
create or replace function public.jobs_track_status()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status is distinct from old.status then
    new.status_changed_at := now();
    if new.status = 'applied' then
      if new.applied_at is null then new.applied_at := now(); end if;
      if new.follow_up_on is null then
        new.follow_up_on := (now() at time zone 'Asia/Kolkata')::date + 7;
      end if;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists jobs_track_status on public.jobs;
create trigger jobs_track_status
  before update of status on public.jobs
  for each row execute function public.jobs_track_status();

-- Inserts on new rows too, so a job added as "already applied" gets its dates.
create or replace function public.jobs_track_status_insert()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.status_changed_at := coalesce(new.status_changed_at, now());
  if new.status = 'applied' then
    new.applied_at := coalesce(new.applied_at, now());
    new.follow_up_on := coalesce(new.follow_up_on, (now() at time zone 'Asia/Kolkata')::date + 7);
  end if;
  return new;
end;
$$;

drop trigger if exists jobs_track_status_insert on public.jobs;
create trigger jobs_track_status_insert
  before insert on public.jobs
  for each row execute function public.jobs_track_status_insert();

-- History rows. Security definer so the insert works for whoever changed the job
-- (the job's own row-level security already limited who that can be).
create or replace function public.jobs_log_status()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (tg_op = 'INSERT' or new.status is distinct from old.status)
     and new.status in ('ready', 'applied', 'interviewing', 'offer', 'rejected', 'archived') then
    insert into public.job_events (job_id, person, status) values (new.id, new.person, new.status);
  end if;
  return null;
end;
$$;
revoke all on function public.jobs_log_status() from public, anon, authenticated;

drop trigger if exists jobs_log_status on public.jobs;
create trigger jobs_log_status
  after insert or update of status on public.jobs
  for each row execute function public.jobs_log_status();
