// REEV 4.0 registration intake — Supabase Edge Function.
// Deployed as "registration-api". Receives every submission from the
// site's registration forms, and for the paid form types (see
// PAID_FORM_TYPES below), also handles Razorpay order creation + payment
// verification first. Mirrors the old Code.gs (Apps Script) backend
// one-for-one — see SUPABASE_SETUP.md.
//
// Secrets this function reads from its environment (set via
// `supabase secrets set`, never committed to git — see SUPABASE_SETUP.md):
//   RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET
//   RESEND_API_KEY (optional — confirmation emails are skipped, not broken,
//   if this isn't set; see sendConfirmationEmail below)
//   OTP_SIGNING_SECRET, REQUIRE_EMAIL_OTP (email verification — see the
//   "Email OTP" section below and supabase/email_otp.sql; enforcement stays
//   OFF until REQUIRE_EMAIL_OTP is exactly "true")
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically by
// the Supabase runtime — you don't set those yourself.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RAZORPAY_KEY_ID = Deno.env.get("RAZORPAY_KEY_ID") ?? "";
const RAZORPAY_KEY_SECRET = Deno.env.get("RAZORPAY_KEY_SECRET") ?? "";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const RESEND_FROM_EMAIL = Deno.env.get("RESEND_FROM_EMAIL") ?? "REEV SAEINDIA <onboarding@resend.dev>";
const OTP_SIGNING_SECRET = Deno.env.get("OTP_SIGNING_SECRET") ?? "";
const REQUIRE_EMAIL_OTP = Deno.env.get("REQUIRE_EMAIL_OTP") === "true";

// The amounts actually charged. The "₹20,000"/"₹2,000" text on the site is
// just a label — these constants are the only thing that decides what gets
// billed, exactly like TEAM_FEE_PAISE did in the old Code.gs.
const TEAM_FEE_PAISE = 2000000; // ₹20,000
const INDIVIDUAL_FEE_PAISE = 200000; // ₹2,000

const PAID_FORM_TYPES = new Set(["team", "phase1PrevTeam", "phase1NewTeam", "individual"]);

function feeForFormType(formType: string): number {
  return formType === "individual" ? INDIVIDUAL_FEE_PAISE : TEAM_FEE_PAISE;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

// service_role client — bypasses RLS by design. This is the only piece of
// code allowed to write to these tables; see schema.sql's note at the top.
const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }

  let data: Record<string, any> = {};
  let formType = "";

  try {
    data = await req.json();

    // Honeypot: every public form has a "website" field that's hidden
    // off-screen (see register.html) — a real visitor never fills it in,
    // a bot filling every field usually does. Caught bots get a fake
    // success (so they don't learn to skip the field) and nothing is
    // written; logged as BLOCKED for visibility in submission_logs.
    if (data.website) {
      await logAttempt(data.formType || data.action || "(unknown)", data, "BLOCKED", "Honeypot field filled");
      return jsonResponse({ ok: true });
    }

    if (data.action === "sendOtp") return await handleSendOtp(data);
    if (data.action === "verifyOtp") return await handleVerifyOtp(data);

    const otpFailure = await checkEmailOtp(data);
    if (otpFailure) {
      await logAttempt(data.formType || data.action || "(unknown)", data, "BLOCKED", "Email not verified");
      return jsonResponse(otpFailure);
    }

    if (data.action === "createOrder") {
      return await handleCreateOrder(data);
    }

    formType = data.formType || "(missing)";

    if (PAID_FORM_TYPES.has(formType)) {
      const verified = await verifyPayment(
        data.razorpay_order_id,
        data.razorpay_payment_id,
        data.razorpay_signature,
      );
      if (!verified) {
        await logAttempt(formType, data, "ERROR", "Payment verification failed");
        return jsonResponse({
          ok: false,
          error: `Payment verification failed. If you were charged, contact us with payment ID ${data.razorpay_payment_id || "(none)"}.`,
        });
      }
    }

    const result = await submitForm(formType, data);
    await logAttempt(formType, data, result.ok ? "OK" : "ERROR", result.ok ? "" : result.error!);
    if (result.ok) await sendConfirmationEmail(formType, data);
    return jsonResponse(result);
  } catch (err) {
    await logAttempt(formType, data, "ERROR", String(err));
    return jsonResponse({ ok: false, error: String(err) });
  }
});

// ---- Email OTP ---------------------------------------------------------------
// Flow: the form calls sendOtp (emails a 6-digit code), then verifyOtp (checks
// it and returns a signed, email-bound otpToken). Every createOrder and every
// final submission must then carry that token, checked by checkEmailOtp.
// Nothing is enforced until REQUIRE_EMAIL_OTP="true", so this can be deployed
// ahead of the site change without affecting live registrations.

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_TOKEN_TTL_MS = 2 * 60 * 60 * 1000; // long enough to cover paying and a retry
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_SENDS_PER_HOUR = 5;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(v: unknown): string {
  return String(v ?? "").trim().toLowerCase();
}

// The address a submission is registering under, whichever field the form uses.
function otpEmailFor(data: Record<string, any>): string {
  return normalizeEmail(data.captainEmail || data.email || data.contactEmail);
}

async function hmacHex(message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(OTP_SIGNING_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Token = "<expiry-ms>.<HMAC(otp-token|email|expiry)>". The email isn't in the
// token; it's bound through the signature, so a token only validates for the
// exact address it was issued to.
async function issueOtpToken(email: string): Promise<string> {
  const exp = Date.now() + OTP_TOKEN_TTL_MS;
  return `${exp}.${await hmacHex(`otp-token|${email}|${exp}`)}`;
}

async function otpTokenValidFor(token: unknown, email: string): Promise<boolean> {
  if (typeof token !== "string" || !email || !OTP_SIGNING_SECRET) return false;
  const [exp, sig] = token.split(".");
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  return safeEqual(await hmacHex(`otp-token|${email}|${exp}`), sig);
}

// Returns a failure result when verification is required and missing/invalid,
// otherwise null. Applied to every createOrder and every submission.
async function checkEmailOtp(data: Record<string, any>): Promise<{ ok: false; error: string } | null> {
  if (!REQUIRE_EMAIL_OTP) return null;
  if (await otpTokenValidFor(data.otpToken, otpEmailFor(data))) return null;
  return { ok: false, error: "Please verify your email address with the code we send you before submitting." };
}

async function handleSendOtp(data: Record<string, any>) {
  if (!OTP_SIGNING_SECRET || !RESEND_API_KEY) {
    return jsonResponse({ ok: false, error: "Email verification isn’t available right now — please try again shortly." });
  }
  const email = normalizeEmail(data.email);
  if (!EMAIL_RE.test(email)) return jsonResponse({ ok: false, error: "Enter a valid email address first." });

  const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { data: recent, error: recentErr } = await supabase
    .from("email_otps")
    .select("created_at")
    .eq("email", email)
    .gte("created_at", hourAgo)
    .order("created_at", { ascending: false });
  if (recentErr) return jsonResponse({ ok: false, error: "Could not send a code — please try again." });
  if (recent && recent.length >= OTP_MAX_SENDS_PER_HOUR) {
    return jsonResponse({ ok: false, error: "Too many codes requested for this email. Please try again in an hour." });
  }
  if (recent && recent.length && Date.now() - new Date(recent[0].created_at).getTime() < OTP_RESEND_COOLDOWN_MS) {
    return jsonResponse({ ok: false, error: "A code was just sent — please wait a minute before requesting another." });
  }

  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  const code = String(buf[0] % 1000000).padStart(6, "0");

  const { error: insertErr } = await supabase.from("email_otps").insert({
    email,
    code_hash: await hmacHex(`${email}|${code}`),
    expires_at: new Date(Date.now() + OTP_TTL_MS).toISOString(),
  });
  if (insertErr) return jsonResponse({ ok: false, error: "Could not send a code — please try again." });

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${RESEND_API_KEY}` },
      body: JSON.stringify({
        from: RESEND_FROM_EMAIL,
        to: [email],
        subject: `Your REEV SAEINDIA 4.0 verification code: ${code}`,
        html:
          `<p>Your verification code for the REEV SAEINDIA 4.0 registration form is:</p>` +
          `<p style="font-size:24px;letter-spacing:4px"><strong>${code}</strong></p>` +
          `<p>It expires in 10 minutes. If you didn’t request it, you can ignore this email.</p>` +
          `<p>— REEV SAEINDIA, Bengaluru Section</p>`,
      }),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}`);
  } catch (err) {
    await logAttempt("sendOtp", { email }, "ERROR", String(err));
    return jsonResponse({ ok: false, error: "We couldn’t email that address — please check it and try again." });
  }
  return jsonResponse({ ok: true });
}

async function handleVerifyOtp(data: Record<string, any>) {
  if (!OTP_SIGNING_SECRET) return jsonResponse({ ok: false, error: "Email verification isn’t available right now." });
  const email = normalizeEmail(data.email);
  const code = String(data.code ?? "").trim();
  if (!EMAIL_RE.test(email) || !/^\d{6}$/.test(code)) {
    return jsonResponse({ ok: false, error: "Enter the 6-digit code from the email." });
  }

  const { data: rows, error } = await supabase
    .from("email_otps")
    .select("id, code_hash, attempts")
    .eq("email", email)
    .eq("consumed", false)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) return jsonResponse({ ok: false, error: "Could not verify the code — please try again." });
  const row = rows?.[0];
  if (!row) return jsonResponse({ ok: false, error: "That code has expired — please request a new one." });
  if (row.attempts >= OTP_MAX_ATTEMPTS) {
    return jsonResponse({ ok: false, error: "Too many incorrect attempts — please request a new code." });
  }

  await supabase.from("email_otps").update({ attempts: row.attempts + 1 }).eq("id", row.id);

  if (!safeEqual(await hmacHex(`${email}|${code}`), row.code_hash)) {
    return jsonResponse({ ok: false, error: "That code isn’t right — please check it and try again." });
  }

  await supabase.from("email_otps").update({ consumed: true }).eq("id", row.id);
  return jsonResponse({ ok: true, otpToken: await issueOtpToken(email) });
}

// ---- Razorpay order creation ----------------------------------------------

async function handleCreateOrder(data: Record<string, any>) {
  if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
    return jsonResponse({ ok: false, error: "Payment isn’t connected yet — check back soon." });
  }

  // Validate the registration itself — including the one-email-per-type
  // check — BEFORE ever creating a Razorpay order. Nobody should pay only
  // to be told afterward their email was already used or a required field
  // was missing.
  const formType = data.formType || "";
  const validation = formType === "individual"
    ? await validateIndividualRegistration(data)
    : await validateTeamRegistration(formType, data);
  if (!validation.ok) return jsonResponse(validation);

  const res = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic " + btoa(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`),
    },
    body: JSON.stringify({
      amount: feeForFormType(formType),
      currency: "INR",
      receipt: "reev4-" + Date.now(),
      payment_capture: 1,
    }),
  });
  const body = await res.json();
  if (!res.ok || !body.id) {
    return jsonResponse({ ok: false, error: body?.error?.description || "Could not start payment." });
  }
  return jsonResponse({ ok: true, orderId: body.id, amount: body.amount, currency: body.currency });
}

// Razorpay's documented verification formula: HMAC-SHA256 of
// "order_id|payment_id" using the Key Secret must equal the signature
// Razorpay's Checkout widget handed back. This is what actually proves a
// payment happened — never trust a client claiming "I paid" without it.
async function verifyPayment(orderId?: string, paymentId?: string, signature?: string) {
  if (!orderId || !paymentId || !signature || !RAZORPAY_KEY_SECRET) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(RAZORPAY_KEY_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${orderId}|${paymentId}`));
  const expected = Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return expected === signature;
}

// ---- Submission handling ---------------------------------------------------

type SubmitResult = { ok: true } | { ok: false; error: string };

function missingField(data: Record<string, any>, keys: string[]): string | null {
  for (const k of keys) {
    if (!data[k] || String(data[k]).trim() === "") return `Missing required field: ${k}`;
  }
  return null;
}

function parseParticipants(json?: string): Array<{ name: string; branch?: string; year?: string; email?: string; phone?: string }> {
  try {
    const arr = JSON.parse(json || "[]");
    return Array.isArray(arr) ? arr.filter((m: any) => m && m.name) : [];
  } catch {
    return [];
  }
}

// One email per registration TYPE, not globally — the same address can be
// a team contact and also a judge/mentor/etc, just not submit the same
// form twice. True Postgres unique indexes (see supabase/email_uniqueness.sql)
// are the hard guarantee; this is a friendly pre-check so a paying team
// isn't charged only to be told afterward, and duplicateEmailError() below
// is the matching last-resort catch on the actual insert (covers the race
// between two people submitting the same email at the same instant).
function isUniqueViolation(error: any): boolean {
  return !!error && error.code === "23505";
}

function duplicateEmailError(label: string): SubmitResult {
  return {
    ok: false,
    error: `This email has already been used to register as a ${label} for REEV 4.0. If you believe this is a mistake, contact us.`,
  };
}

async function emailAlreadyUsed(table: string, column: string, email: string): Promise<boolean | SubmitResult> {
  const { data: existing, error } = await supabase.from(table).select("id").eq(column, email).limit(1);
  if (error) return { ok: false, error: error.message };
  return !!(existing && existing.length);
}

// Shared by both the pre-payment check (handleCreateOrder) and the actual
// write (submitTeamRegistration), so the two can never drift out of sync.
async function validateTeamRegistration(formType: string, data: Record<string, any>): Promise<SubmitResult> {
  const contactName = data.captainName || data.contactName;
  const contactEmail = data.captainEmail || data.email;
  const contactPhone = data.captainPhone || data.phone;

  const requiredBase = [
    "collegeName", "teamName",
    "advisor1Name", "advisor1Email", "advisor1Phone",
    "advisor2Name", "advisor2Email", "advisor2Phone",
  ];
  if (formType === "phase1PrevTeam") requiredBase.push("edition");
  const err = missingField(data, requiredBase) ||
    (!contactName ? "Missing required field: contact name" : null) ||
    (!contactEmail ? "Missing required field: email" : null) ||
    (!contactPhone ? "Missing required field: phone" : null);
  if (err) return { ok: false, error: err };

  const used = await emailAlreadyUsed("team_registrations", "contact_email", contactEmail);
  if (typeof used === "object") return used; // lookup itself errored
  if (used) return duplicateEmailError("team");

  return { ok: true };
}

// Shared by both the pre-payment check (handleCreateOrder) and the actual
// write (submitIndividualRegistration) — same reasoning as
// validateTeamRegistration above. Distinct from the older, free
// phase1Individual path, which is untouched by this.
async function validateIndividualRegistration(data: Record<string, any>): Promise<SubmitResult> {
  const err = missingField(data, ["fullName", "college", "year", "reason", "email", "phone"]);
  if (err) return { ok: false, error: err };

  const used = await emailAlreadyUsed("individuals", "email", data.email);
  if (typeof used === "object") return used;
  if (used) return duplicateEmailError("individual");

  return { ok: true };
}

async function submitForm(formType: string, data: Record<string, any>): Promise<SubmitResult> {
  switch (formType) {
    case "team":
    case "phase1PrevTeam":
    case "phase1NewTeam":
      return submitTeamRegistration(formType, data);
    case "judge": {
      const err = missingField(data, ["fullName", "organisation", "expertise", "email", "phone"]);
      if (err) return { ok: false, error: err };
      const used = await emailAlreadyUsed("judges", "email", data.email);
      if (typeof used === "object") return used;
      if (used) return duplicateEmailError("judge");
      const { error } = await supabase.from("judges").insert({
        full_name: data.fullName,
        organisation: data.organisation,
        expertise: data.expertise,
        email: data.email,
        phone: data.phone,
        notes: data.notes || null,
      });
      if (error) return isUniqueViolation(error) ? duplicateEmailError("judge") : { ok: false, error: error.message };
      return { ok: true };
    }
    case "techteamStudent": {
      const err = missingField(data, ["fullName", "college", "year", "interest", "email", "phone"]);
      if (err) return { ok: false, error: err };
      const used = await emailAlreadyUsed("student_volunteers", "email", data.email);
      if (typeof used === "object") return used;
      if (used) return duplicateEmailError("student volunteer");
      const { error } = await supabase.from("student_volunteers").insert({
        full_name: data.fullName,
        college: data.college,
        year: data.year,
        interest: data.interest,
        email: data.email,
        phone: data.phone,
      });
      if (error) return isUniqueViolation(error) ? duplicateEmailError("student volunteer") : { ok: false, error: error.message };
      return { ok: true };
    }
    case "techteamMentor": {
      const err = missingField(data, ["fullName", "organisation", "expertise", "email", "phone"]);
      if (err) return { ok: false, error: err };
      const used = await emailAlreadyUsed("mentors", "email", data.email);
      if (typeof used === "object") return used;
      if (used) return duplicateEmailError("mentor");
      const { error } = await supabase.from("mentors").insert({
        full_name: data.fullName,
        organisation: data.organisation,
        expertise: data.expertise,
        email: data.email,
        phone: data.phone,
        notes: data.notes || null,
      });
      if (error) return isUniqueViolation(error) ? duplicateEmailError("mentor") : { ok: false, error: error.message };
      return { ok: true };
    }
    case "techteamSme": {
      const err = missingField(data, ["fullName", "organisation", "expertise", "email", "phone"]);
      if (err) return { ok: false, error: err };
      const used = await emailAlreadyUsed("smes", "email", data.email);
      if (typeof used === "object") return used;
      if (used) return duplicateEmailError("SME");
      const { error } = await supabase.from("smes").insert({
        full_name: data.fullName,
        organisation: data.organisation,
        expertise: data.expertise,
        email: data.email,
        phone: data.phone,
      });
      if (error) return isUniqueViolation(error) ? duplicateEmailError("SME") : { ok: false, error: error.message };
      return { ok: true };
    }
    case "individual":
      return submitIndividualRegistration(data);
    case "phase1Individual": {
      const err = missingField(data, ["fullName", "college", "year", "reason", "email", "phone"]);
      if (err) return { ok: false, error: err };
      const used = await emailAlreadyUsed("individuals", "email", data.email);
      if (typeof used === "object") return used;
      if (used) return duplicateEmailError("individual");
      const { error } = await supabase.from("individuals").insert({
        full_name: data.fullName,
        college: data.college,
        year: data.year,
        reason: data.reason,
        email: data.email,
        phone: data.phone,
      });
      if (error) return isUniqueViolation(error) ? duplicateEmailError("individual") : { ok: false, error: error.message };
      return { ok: true };
    }
    default:
      return { ok: false, error: "Unknown form type" };
  }
}

async function submitTeamRegistration(formType: string, data: Record<string, any>): Promise<SubmitResult> {
  const registrationType = formType === "team" ? "team" : formType === "phase1PrevTeam" ? "phase1_prev_team" : "phase1_new_team";

  const contactName = data.captainName || data.contactName;
  const contactEmail = data.captainEmail || data.email;
  const contactPhone = data.captainPhone || data.phone;

  // Re-validates (including the email-already-used check) even though
  // handleCreateOrder already did this before payment — cheap, and closes
  // the race where two people submit the same email at nearly the same
  // instant. The unique index catch just below is the final backstop.
  const validation = await validateTeamRegistration(formType, data);
  if (!validation.ok) return validation;

  // Reaching here means: for team/phase1PrevTeam/phase1NewTeam, doPost's
  // caller has already verified the Razorpay signature — this row only
  // gets created for a genuinely paid registration.
  const members = parseParticipants(data.participants);

  // Payment row goes in FIRST, deliberately, and on its own (team_registration_id
  // null for now) — this is what payments_razorpay_payment_id_key (see
  // supabase/payment_idempotency.sql) actually protects. If this exact
  // payment was already used for a registration (retry after a network
  // blip, accidental double-submit, etc.), this insert fails fast on that
  // unique constraint and nothing else below runs — no duplicate
  // registration gets created for one real charge.
  const { data: paymentRow, error: paymentErr } = await supabase
    .from("payments")
    .insert({
      razorpay_order_id: data.razorpay_order_id,
      razorpay_payment_id: data.razorpay_payment_id,
      razorpay_signature: data.razorpay_signature,
      amount_paise: TEAM_FEE_PAISE,
      status: "verified",
      verified_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (paymentErr) {
    if (paymentErr.code === "23505") {
      // unique_violation on razorpay_payment_id — this payment already
      // completed a registration once.
      return {
        ok: false,
        error: "This payment has already been used to complete a registration. If you believe this is a mistake, contact us with payment ID " +
          (data.razorpay_payment_id || "(none)") + ".",
      };
    }
    return { ok: false, error: paymentErr.message };
  }

  const { data: row, error } = await supabase
    .from("team_registrations")
    .insert({
      registration_type: registrationType,
      college_name: data.collegeName,
      team_name: data.teamName,
      edition: data.edition || null,
      contact_name: contactName,
      contact_email: contactEmail,
      contact_phone: contactPhone,
      team_size: Number(data.teamSize) || members.length + 1,
      notes: data.notes || null,
      advisor1_name: data.advisor1Name,
      advisor1_email: data.advisor1Email,
      advisor1_phone: data.advisor1Phone,
      advisor2_name: data.advisor2Name,
      advisor2_email: data.advisor2Email,
      advisor2_phone: data.advisor2Phone,
      payment_status: "paid",
      payment_id: data.razorpay_payment_id,
      amount_paid_inr: TEAM_FEE_PAISE / 100,
    })
    .select()
    .single();

  // Payment is already safely recorded above even if anything from here
  // down fails — it just won't be linked to a registration yet. That's a
  // real payment needing a manual look via the payments audit trail
  // (never a lost/unrecorded charge), not a silent failure.
  if (error) {
    return isUniqueViolation(error) ? duplicateEmailError("team") : { ok: false, error: error.message };
  }

  if (members.length) {
    const { error: memberErr } = await supabase.from("team_members").insert(
      members.map((m) => ({
        team_registration_id: row.id,
        name: m.name,
        branch: m.branch || null,
        year: m.year || null,
        email: m.email || null,
        phone: m.phone || null,
      })),
    );
    if (memberErr) return { ok: false, error: memberErr.message };
  }

  const { error: linkErr } = await supabase
    .from("payments")
    .update({ team_registration_id: row.id })
    .eq("id", paymentRow.id);
  if (linkErr) return { ok: false, error: linkErr.message };

  return { ok: true };
}

// The paid "Register — Individual" path (register.html, ₹2,000) — same
// shape as submitTeamRegistration: payment row first (so a retried/duplicate
// payment fails fast on payments_razorpay_payment_id_key instead of ever
// reaching the individuals insert), then the individuals row, then link the
// two. Distinct from the older, free phase1Individual path above.
async function submitIndividualRegistration(data: Record<string, any>): Promise<SubmitResult> {
  const validation = await validateIndividualRegistration(data);
  if (!validation.ok) return validation;

  const { data: paymentRow, error: paymentErr } = await supabase
    .from("payments")
    .insert({
      razorpay_order_id: data.razorpay_order_id,
      razorpay_payment_id: data.razorpay_payment_id,
      razorpay_signature: data.razorpay_signature,
      amount_paise: INDIVIDUAL_FEE_PAISE,
      status: "verified",
      verified_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (paymentErr) {
    if (paymentErr.code === "23505") {
      return {
        ok: false,
        error: "This payment has already been used to complete a registration. If you believe this is a mistake, contact us with payment ID " +
          (data.razorpay_payment_id || "(none)") + ".",
      };
    }
    return { ok: false, error: paymentErr.message };
  }

  const { data: row, error } = await supabase
    .from("individuals")
    .insert({
      full_name: data.fullName,
      college: data.college,
      year: data.year,
      reason: data.reason,
      email: data.email,
      phone: data.phone,
      payment_status: "paid",
      payment_id: data.razorpay_payment_id,
      amount_paid_inr: INDIVIDUAL_FEE_PAISE / 100,
    })
    .select()
    .single();

  // Same note as submitTeamRegistration: the payment above is already
  // safely recorded even if this fails — just not linked yet.
  if (error) {
    return isUniqueViolation(error) ? duplicateEmailError("individual") : { ok: false, error: error.message };
  }

  const { error: linkErr } = await supabase
    .from("payments")
    .update({ individual_id: row.id })
    .eq("id", paymentRow.id);
  if (linkErr) return { ok: false, error: linkErr.message };

  return { ok: true };
}

// ---- Logging ----------------------------------------------------------------

async function logAttempt(formType: string, data: Record<string, any>, status: string, error: string) {
  try {
    await supabase.from("submission_logs").insert({
      form_type: formType,
      status,
      error_message: error || null,
      raw_payload: data,
    });
  } catch {
    // never let logging break a real submission
  }
}

// ---- Confirmation email (optional — via Resend) -----------------------------

const FORM_TYPE_LABELS: Record<string, string> = {
  team: "team registration",
  phase1PrevTeam: "team registration",
  phase1NewTeam: "team registration",
  individual: "individual registration",
  judge: "judge registration",
  techteamStudent: "volunteer registration",
  techteamMentor: "mentor registration",
  techteamSme: "SME registration",
  phase1Individual: "registration",
};

// Every form type stashes its "who do we email" info under different field
// names (captainEmail vs email, captainName vs fullName, ...) — this is the
// one place that knows the mapping, shared by nothing else.
function contactInfoFor(formType: string, data: Record<string, any>): { email?: string; name?: string } {
  if (formType === "team" || formType === "phase1PrevTeam" || formType === "phase1NewTeam") {
    return { email: data.captainEmail || data.contactEmail, name: data.captainName || data.contactName };
  }
  return { email: data.email, name: data.fullName };
}

// Best-effort only: a confirmation email failing (missing RESEND_API_KEY,
// Resend being down, a bad address, etc.) must never turn an otherwise-
// successful registration into an error response — that's why every path
// through here is wrapped and swallows its own errors.
async function sendConfirmationEmail(formType: string, data: Record<string, any>) {
  if (!RESEND_API_KEY) return; // not configured yet — silently skip, see SUPABASE_SETUP.md
  const { email, name } = contactInfoFor(formType, data);
  if (!email) return;

  const label = FORM_TYPE_LABELS[formType] || "registration";
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from: RESEND_FROM_EMAIL,
        to: [email],
        subject: "You're registered for REEV SAEINDIA 4.0",
        html:
          `<p>Hi ${name || "there"},</p>` +
          `<p>Thanks — your ${label} for <strong>REEV SAEINDIA 4.0</strong> (Season 2026–27) is confirmed.</p>` +
          `<p>We'll be in touch with next steps as the season moves along. Questions in the meantime? ` +
          `Just reply to this email, or write to <a href="mailto:manager@saeibs.org">manager@saeibs.org</a>.</p>` +
          `<p>— REEV SAEINDIA, Bengaluru Section</p>`,
      }),
    });
  } catch {
    // network/API failure — never let this affect the registration result above
  }
}
