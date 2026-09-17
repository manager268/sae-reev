-- Email OTP verification for the Team registration form's captain email.
-- Run once in Supabase Dashboard -> SQL Editor -> New query -> Run.
-- See SUPABASE_SETUP.md's "Email OTP verification" section for the full
-- walkthrough (Resend setup, what this closes, etc.).
--
-- Same security model as every other table here (see schema.sql's header):
-- RLS on, zero policies, so the public anon key can't touch this table at
-- all. Only the registration-api Edge Function (service_role) can read or
-- write it, via its /sendOtp and /verifyOtp actions.

create table if not exists email_otps (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  purpose text not null default 'team_registration',
  code_hash text not null,       -- SHA-256 of the 6-digit code; the code itself is never stored
  attempts int not null default 0,
  verified boolean not null default false,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- Fast lookup by (email, purpose) for both sendOtp (checking send cooldown)
-- and verifyOtp (finding the row to check the code against).
create index if not exists email_otps_email_purpose_idx on email_otps (email, purpose, created_at desc);

alter table email_otps enable row level security;
-- Intentionally zero policies — see schema.sql's header comment for why.
