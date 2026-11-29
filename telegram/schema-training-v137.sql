-- Free training state only; never alters existing profiles/chips.
create table if not exists public.telegram_training_state (
 id integer primary key check (id=1),
 revision bigint not null default 0 check(revision>=0),
 payload jsonb not null default '{}'::jsonb check(jsonb_typeof(payload)='object'),
 updated_at timestamptz not null default now()
);
alter table public.telegram_training_state enable row level security;
revoke all on public.telegram_training_state from public, anon, authenticated;
grant select, update on public.telegram_training_state to service_role;
insert into public.telegram_training_state(id) values (1) on conflict(id) do nothing;
