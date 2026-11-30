-- Spec 35b: the server's unexpected errors, collected by kind and counted per hour, so a flood of
-- errors adds a few rows. The monitor mails them to the operator. Only the admin role reads and
-- writes them; the server deletes rows older than 30 days.
create table public.error_reports (
  id bigint generated always as identity primary key,
  source text not null check (source in ('server')),
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  hour timestamptz not null check (hour = date_trunc('hour', hour)),
  name text not null check (char_length(name) between 1 and 100),
  message text not null check (char_length(message) <= 500),
  place text not null check (char_length(place) between 1 and 200),
  stack text not null check (char_length(stack) <= 4000),
  count integer not null check (count > 0),
  first_at timestamptz not null,
  last_at timestamptz not null check (last_at >= first_at),
  unique (fingerprint, hour)
);
create index error_reports_last_at_idx on public.error_reports (last_at);
alter table public.error_reports enable row level security;
revoke all on public.error_reports from public, covibes_app;
