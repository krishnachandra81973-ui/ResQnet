-- Run this entire file in Supabase Dashboard > SQL Editor.
create extension if not exists pgcrypto;
create table if not exists public.profiles (
 id uuid primary key references auth.users(id) on delete cascade,
 full_name text not null default '', phone text unique,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create table if not exists public.emergency_contacts (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
 name text not null, phone text not null,
 whatsapp_enabled boolean not null default true, sms_enabled boolean not null default true,
 circle smallint not null default 1 check (circle in (1,2)), created_at timestamptz not null default now(),
 constraint emergency_contacts_phone_format check (phone ~ '^\+[1-9][0-9]{7,14}$')
);
create index if not exists emergency_contacts_user_idx on public.emergency_contacts(user_id);
create table if not exists public.sos_sessions (
 id uuid primary key default gen_random_uuid(), token text not null unique,
 user_id uuid not null references auth.users(id) on delete cascade,
 status text not null default 'ACTIVE', tier text not null default 'TIER_1_SILENT_WATCH', source text not null,
 latitude double precision, longitude double precision, accuracy_m double precision,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now(), ended_at timestamptz
);
create index if not exists sos_sessions_owner_idx on public.sos_sessions(user_id, created_at desc);
create table if not exists public.sos_events (
 id uuid primary key default gen_random_uuid(), session_id uuid not null references public.sos_sessions(id) on delete cascade,
 user_id uuid not null references auth.users(id) on delete cascade, event_type text not null,
 payload jsonb not null default '{}'::jsonb, created_at timestamptz not null default now()
);
create index if not exists sos_events_session_idx on public.sos_events(session_id, created_at);
create table if not exists public.notification_attempts (
 id uuid primary key default gen_random_uuid(), session_id uuid references public.sos_sessions(id) on delete set null,
 user_id uuid not null references auth.users(id) on delete cascade,
 channel text not null check (channel in ('sms','whatsapp')), recipient_masked text not null,
 provider_status text not null, provider_message_id text, created_at timestamptz not null default now()
);
create or replace function public.handle_new_user() returns trigger language plpgsql security definer set search_path = public as $$
begin
 insert into public.profiles (id, full_name, phone) values (new.id, coalesce(new.raw_user_meta_data->>'full_name',''), new.phone)
 on conflict (id) do update set full_name=excluded.full_name, phone=excluded.phone, updated_at=now();
 return new;
end; $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert or update of phone on auth.users for each row execute procedure public.handle_new_user();
alter table public.profiles enable row level security;
alter table public.emergency_contacts enable row level security;
alter table public.sos_sessions enable row level security;
alter table public.sos_events enable row level security;
alter table public.notification_attempts enable row level security;
drop policy if exists "profile owner reads own profile" on public.profiles;
create policy "profile owner reads own profile" on public.profiles for select to authenticated using (auth.uid()=id);
drop policy if exists "profile owner updates own profile" on public.profiles;
create policy "profile owner updates own profile" on public.profiles for update to authenticated using (auth.uid()=id) with check (auth.uid()=id);
drop policy if exists "contacts owner manages own contacts" on public.emergency_contacts;
create policy "contacts owner manages own contacts" on public.emergency_contacts for all to authenticated using (auth.uid()=user_id) with check (auth.uid()=user_id);
drop policy if exists "session owner reads own sessions" on public.sos_sessions;
create policy "session owner reads own sessions" on public.sos_sessions for select to authenticated using (auth.uid()=user_id);
drop policy if exists "session owner reads own events" on public.sos_events;
create policy "session owner reads own events" on public.sos_events for select to authenticated using (auth.uid()=user_id);
drop policy if exists "owner reads own notification attempts" on public.notification_attempts;
create policy "owner reads own notification attempts" on public.notification_attempts for select to authenticated using (auth.uid()=user_id);
revoke all on public.profiles, public.emergency_contacts, public.sos_sessions, public.sos_events, public.notification_attempts from anon;
grant select, update on public.profiles to authenticated;
grant select, insert, update, delete on public.emergency_contacts to authenticated;
grant select on public.sos_sessions, public.sos_events, public.notification_attempts to authenticated;


-- One-use, 60-second tickets for EventSource. Never put the user's bearer token in a URL.
create table if not exists public.sse_tickets (
 id uuid primary key default gen_random_uuid(), ticket_hash text not null unique,
 user_id uuid not null references auth.users(id) on delete cascade,
 session_token text not null references public.sos_sessions(token) on delete cascade,
 expires_at timestamptz not null, consumed_at timestamptz, created_at timestamptz not null default now()
);
alter table public.sse_tickets enable row level security;
revoke all on public.sse_tickets from anon, authenticated;
