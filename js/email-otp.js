/*
  EMAIL OTP VERIFICATION — Team registration's captain email only, for now.

  Talks to the same registration-api Edge Function as registration-form.js,
  using two new actions it doesn't know about: { action: "sendOtp", email }
  and { action: "verifyOtp", email, code } (see supabase/functions/
  registration-api/index.ts and supabase/email_otp.sql).

  What this file owns:
    - "Verify" button next to the captain email field -> sends a 6-digit
      code to that address.
    - Code input + "Confirm" button -> checks it.
    - On success, sets a hidden `emailVerified` field to "true" (sent along
      with the rest of the form — informational only, see below) and fires
      a "reev:email-verified" CustomEvent on the <form> so
      team-registration-steps.js can block "Next" until this happened.
    - If the visitor edits the email after verifying, verification is
      reset — a code proves control of the address it was sent to, not
      whatever's in the field five edits later.

  What this file does NOT own: the actual enforcement. A visitor could
  disable this script, delete the hidden field, or forge emailVerified from
  devtools — none of that matters, because handleCreateOrder /
  submitTeamRegistration in the Edge Function independently check
  isEmailVerified(email) against the email_otps table itself before a
  Razorpay order is ever created or a registration ever written. This file
  is purely the UX layer on top of that server-side gate.
*/
(function () {
  const cfg = window.REGISTRATION_CONFIG;
  if (!cfg || !cfg.supabaseUrl || !cfg.supabaseAnonKey) return; // registration-form.js already shows the "not connected" locked state

  const functionUrl = `${cfg.supabaseUrl.replace(/\/+$/, '')}/functions/v1/registration-api`;
  const RESEND_COOLDOWN_SECONDS = 45; // keep in sync with OTP_RESEND_COOLDOWN_MS server-side

  function callBackend(body) {
    return fetch(functionUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: cfg.supabaseAnonKey,
        Authorization: 'Bearer ' + cfg.supabaseAnonKey
      },
      body: JSON.stringify(body)
    }).then((res) => res.json());
  }

  document.querySelectorAll('[data-otp-field]').forEach((field) => {
    const form = field.closest('form');
    const emailInput = field.querySelector('[data-otp-email]');
    const sendBtn = field.querySelector('[data-otp-send]');
    const codeRow = field.querySelector('[data-otp-code-row]');
    const codeInput = field.querySelector('[data-otp-code]');
    const confirmBtn = field.querySelector('[data-otp-confirm]');
    const resendBtn = field.querySelector('[data-otp-resend]');
    const statusEl = field.querySelector('[data-otp-status]');
    const verifiedFlag = field.querySelector('[data-otp-verified-flag]');
    if (!form || !emailInput || !sendBtn || !codeRow || !codeInput || !confirmBtn) return;

    let cooldownTimer = null;

    function setStatus(text, kind) {
      if (!statusEl) return;
      statusEl.textContent = text || '';
      statusEl.className = 'otp-status' + (kind ? ' otp-status-' + kind : '');
    }

    function setVerified(isVerified) {
      form._emailVerified = isVerified;
      if (verifiedFlag) verifiedFlag.value = isVerified ? 'true' : '';
      field.classList.toggle('otp-field-verified', isVerified);
      form.dispatchEvent(new CustomEvent('reev:email-verified', { detail: { verified: isVerified } }));
    }

    function resetVerification(reason) {
      if (form._emailVerified) setVerified(false);
      codeRow.hidden = true;
      codeInput.value = '';
      if (reason) setStatus(reason, '');
    }

    function startCooldown() {
      let remaining = RESEND_COOLDOWN_SECONDS;
      sendBtn.disabled = true;
      if (resendBtn) { resendBtn.hidden = false; resendBtn.disabled = true; }
      const tick = () => {
        remaining -= 1;
        const label = `Resend code (${remaining}s)`;
        if (resendBtn) resendBtn.textContent = label;
        if (remaining <= 0) {
          clearInterval(cooldownTimer);
          sendBtn.disabled = false;
          if (resendBtn) { resendBtn.disabled = false; resendBtn.textContent = 'Resend code'; }
        }
      };
      if (cooldownTimer) clearInterval(cooldownTimer);
      cooldownTimer = setInterval(tick, 1000);
      tick();
    }

    function sendCode() {
      const email = emailInput.value.trim();
      if (!email || !emailInput.checkValidity()) {
        emailInput.reportValidity();
        return;
      }
      sendBtn.disabled = true;
      setStatus('Sending code…', 'pending');
      callBackend({ action: 'sendOtp', email })
        .then((res) => {
          if (res && res.ok) {
            codeRow.hidden = false;
            codeInput.focus();
            setStatus('Code sent — check your inbox (and spam folder).', 'pending');
            startCooldown();
          } else {
            sendBtn.disabled = false;
            setStatus((res && res.error) || 'Could not send code — please try again.', 'error');
          }
        })
        .catch(() => {
          sendBtn.disabled = false;
          setStatus('Network error — please try again.', 'error');
        });
    }

    function confirmCode() {
      const email = emailInput.value.trim();
      const code = codeInput.value.trim();
      if (!code) {
        codeInput.focus();
        return;
      }
      confirmBtn.disabled = true;
      setStatus('Checking…', 'pending');
      callBackend({ action: 'verifyOtp', email, code })
        .then((res) => {
          confirmBtn.disabled = false;
          if (res && res.ok) {
            setStatus('✓ Email verified', 'success');
            codeRow.hidden = true;
            emailInput.readOnly = true; // lock the now-verified address; editing it again resets verification, see the input listener below
            sendBtn.hidden = true;
            if (cooldownTimer) clearInterval(cooldownTimer);
            setVerified(true);
          } else {
            setStatus((res && res.error) || 'That code isn’t right — check and try again.', 'error');
          }
        })
        .catch(() => {
          confirmBtn.disabled = false;
          setStatus('Network error — please try again.', 'error');
        });
    }

    sendBtn.addEventListener('click', sendCode);
    if (resendBtn) resendBtn.addEventListener('click', sendCode);
    confirmBtn.addEventListener('click', confirmCode);
    codeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); confirmCode(); }
    });

    // Editing the email after verifying invalidates that verification —
    // the code proved control of the OLD value, not whatever's here now.
    // (Once verified the field is set readOnly above, but a visitor could
    // still clear readOnly via devtools — this listener is what actually
    // matters, same "don't trust the client" spirit as the rest of the
    // form; the real gate is server-side regardless.)
    emailInput.addEventListener('input', () => {
      if (form._emailVerified) {
        emailInput.readOnly = false;
        sendBtn.hidden = false;
        resetVerification('Email changed — verify it again.');
      }
    });

    setVerified(false); // initial state: unverified until proven otherwise
  });
})();
