-- Email OTP verification for the registration forms.
-- Run once in Supabase Dashboard -> SQL Editor -> New query -> Run.
-- Safe to re-run.
--
-- Same access model as every other table here: RLS on, zero policies, so
-- only the registration-api Edge Function (service_role) can touch it.
-- Only a keyed hash of each code is stored, never the code itself.

create table if not exists email_otps (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  email text not null,          -- lower-cased, trimmed
  code_hash text not null,      -- HMAC-SHA256(OTP_SIGNING_SECRET, email|code)
  expires_at timestamptz not null,
  attempts int not null default 0,
  consumed boolean not null default false
);

create index if not exists email_otps_email_created_idx
  on email_otps (email, created_at desc);

alter table email_otps enable row level security;
