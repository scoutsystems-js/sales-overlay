const express = require('express');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { requireAuth } = require('../middleware/auth');
const welcomeEmail = require('../lib/welcome-email');
const { CANONICAL_ORIGIN } = require('../config');
const { linkTargetsSetPassword } = require('../lib/recovery-link');
const { createRateLimiter } = require('../lib/rate-limiter');
const { requiresSessionReset } = require('../lib/session-reset');
const { claimBackdateEntitlement } = require('../lib/backdate-entitlement');
const { hasPersonalCloserWorkspace } = require('../lib/personal-closer-workspace');

var router = express.Router();

// Lazy Supabase client — only created on first request so a missing env var
// returns a clean 503 from the route instead of crashing `require()` at boot.
// If Railway forgets to set SUPABASE_URL, /health and /download still work.
var _supabase = null;
function getSupabase() {
  if (_supabase) return _supabase;
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) {
    throw new Error('Supabase not configured — set SUPABASE_URL and SUPABASE_ANON_KEY in Railway Variables.');
  }
  _supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
  return _supabase;
}

// Separate service-role client for reads that need to bypass RLS (e.g. /me
// reading user_profiles — the SELECT policy allows it anyway, but using the
// admin client keeps /me robust if policies change).
var _adminSupabase = null;
function getAdminClient() {
  if (_adminSupabase) return _adminSupabase;
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Supabase admin not configured — set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Railway Variables.');
  }
  _adminSupabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  return _adminSupabase;
}

// Wraps a route handler so a getSupabase() throw turns into a 503 response.
function handleConfigError(err, res) {
  if (err.message && err.message.indexOf('not configured') !== -1) {
    console.error('[auth] Config error:', err.message);
    return res.status(503).json({ error: err.message });
  }
  return null;
}

// Sign up — DISABLED (2026-07-31). Scout is invite-only. FD-2 hid the Sign Up tab,
// but this endpoint kept provisioning accounts via supabase.auth.signUp — which
// contradicts invite-only and was a source of orphan auth rows (auth user, no
// user_profiles). Accounts are created ONLY through the admin flow
// (POST /admin/users → provisionUser). This handler now rejects WITHOUT ever
// touching Supabase, so it can never provision. The only prior callers were the
// dead desktop app and the hidden web tab — no live legitimate caller.
function signupDisabled(req, res) {
  return res.status(403).json({ error: 'Scout is invite-only — ask your admin for an invite. Public sign-up is disabled.' });
}
router.post('/signup', signupDisabled);
router._signupDisabled = signupDisabled;

// Log in with email + password
router.post('/login', async function(req, res) {
  var { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password required' });
  }

  try {
    var supabase = getSupabase();
    var { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) return res.status(400).json({ error: error.message });
    res.json({
      token: data.session.access_token,
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
      expires_at: data.session.expires_at,
      user: data.user,
    });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[auth] Login error:', err.message);
    res.status(500).json({ error: 'Login failed' });
  }
});

// Get Google OAuth URL — Electron app opens this in a browser window,
// user logs in, gets redirected back with a session token.
router.get('/google', async function(req, res) {
  try {
    var supabase = getSupabase();
    var { data, error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: 'scout://auth/callback', // Custom URL scheme — Electron intercepts this
      },
    });
    if (error) return res.status(400).json({ error: error.message });
    res.json({ url: data.url });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[auth] Google OAuth error:', err.message);
    res.status(500).json({ error: 'Google OAuth failed' });
  }
});

// Return the caller's identity + role. Used by login.html to decide where
// to redirect after a successful login (owner/admin → /admin, user →
// /dashboard). Un-onboarded users have no user_profiles row — default to
// 'user' in memory, matching the requireRole middleware's own default.
// ── POST /auth/set-password ──────────────────────────────────────────────────
// Called by the /set-password page with the recovery-session access token from
// the Supabase verify redirect (Authorization: Bearer <access_token>). Verifies
// the token server-side, then sets the password via the admin API. Never logs
// the password or the token — uid only.
var _adminAuth = null;
function getAdminAuth() {
  if (_adminAuth) return _adminAuth;
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Supabase admin not configured — set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Railway Variables.');
  }
  _adminAuth = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  return _adminAuth;
}

router.post('/set-password', async function(req, res) {
  try {
    var authHeader = req.get('Authorization') || '';
    var token = authHeader.indexOf('Bearer ') === 0 ? authHeader.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Missing access token' });
    var password = req.body && req.body.password;
    if (typeof password !== 'string' || password.length < 10) {
      return res.status(400).json({ error: 'Password must be at least 10 characters.' });
    }
    if (password.length > 200) return res.status(400).json({ error: 'Password is too long.' });

    var admin = getAdminAuth();
    var who = await admin.auth.getUser(token);
    if (who.error || !who.data || !who.data.user) {
      return res.status(401).json({ error: 'This link has expired or already been used.' });
    }
    var upd = await admin.auth.admin.updateUserById(who.data.user.id, { password: password });
    if (upd.error) {
      console.error('[auth] set-password update failed for user ' + who.data.user.id + ': ' + upd.error.message);
      return res.status(500).json({ error: 'Could not set the password. Please try again.' });
    }
    console.log('[auth] set-password: password set for user ' + who.data.user.id);
    res.json({ ok: true });
  } catch (err) {
    if (err.message && err.message.indexOf('not configured') !== -1) return res.status(503).json({ error: err.message });
    console.error('[auth] set-password error:', err.message);
    res.status(500).json({ error: 'Could not set the password. Please try again.' });
  }
});

// ── POST /auth/forgot-password ───────────────────────────────────────────────
// Unauthenticated self-service password reset (FD-1). Reuses the invite
// machinery exactly: generateLink({type:'recovery'}) → Resend → /set-password →
// POST /auth/set-password. Differs only by trigger (?flow=reset for copy) and by
// the three NON-NEGOTIABLES below, all because it's unauthenticated + sends mail:
//   1. ENUMERATION-SAFE — identical 200 body whether or not the address has an
//      account; mint+send run AFTER responding (setImmediate) so neither body nor
//      timing can reveal existence.
//   2. RATE LIMITED per-IP AND per-email (built here — nothing to reuse); either
//      bucket full → generic 429, existence-agnostic.
//   3. LOUD-FAIL link guard — a minted link that doesn't target /set-password is
//      a dud (GoTrue Site-URL fallback) and is never emailed (linkTargetsSetPassword).
var _resetIpLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });   // 10 / 15 min / IP
var _resetEmailLimiter = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 5 }); // 5 / hour / email

// Behind Railway's proxy the real client is the first hop of X-Forwarded-For.
function clientIp(req) {
  var xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
}
function looksLikeEmail(s) {
  if (typeof s !== 'string') return false;
  var v = s.trim();
  return v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}
// One identical success body — the enumeration-safe contract.
var RESET_SENT_BODY = { ok: true, message: "If an account exists for that email, we've emailed a password reset link." };

router.post('/forgot-password', function(req, res) {
  var raw = req.body && req.body.email;
  if (!looksLikeEmail(raw)) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }
  var email = String(raw).trim().toLowerCase();

  // Both limiters are checked BEFORE any account lookup, so a 429 is identical
  // for real and non-existent addresses (no enumeration via throttling).
  var ipHit = _resetIpLimiter.hit('ip:' + clientIp(req));
  var emailHit = _resetEmailLimiter.hit('email:' + email);
  if (!ipHit.allowed || !emailHit.allowed) {
    var retryMs = Math.max(ipHit.retryAfterMs || 0, emailHit.retryAfterMs || 0);
    res.set('Retry-After', String(Math.ceil(retryMs / 1000)));
    return res.status(429).json({ error: 'Too many requests. Please wait a bit and try again.' });
  }

  // Respond immediately + identically; do the mint+send off the response path.
  res.status(200).json(RESET_SENT_BODY);
  setImmediate(function () { deliverPasswordReset(email); });
});

// Fire-and-forget delivery. Never touches the (already-sent) response. Silent on
// "no account" (the common not-found case); loud (server log only, no PII) on a
// dud link or a send failure.
async function deliverPasswordReset(email) {
  try {
    if (!welcomeEmail.isConfigured()) {
      console.warn('[auth] forgot-password: RESEND not configured — reset request received but no email can be sent');
      return;
    }
    var admin = getAdminAuth();
    var r = await admin.auth.admin.generateLink({
      type: 'recovery',
      email: email,
      options: { redirectTo: CANONICAL_ORIGIN + '/set-password?flow=reset' },
    });
    if (r.error || !r.data || !r.data.properties || !r.data.properties.action_link) {
      console.log('[auth] forgot-password: no recovery link minted (likely no account for this address)');
      return;
    }
    var link = r.data.properties.action_link;
    if (!linkTargetsSetPassword(link)) {
      console.error('[auth] forgot-password: minted link REJECTED — redirect_to was not honored. Add ' + CANONICAL_ORIGIN + '/set-password?flow=reset (or a /set-password* wildcard) to the Supabase Auth redirect allowlist. No email sent.');
      return;
    }
    var sent = await welcomeEmail.sendPasswordResetEmail({ email: email, actionLink: link });
    if (!sent.sent) console.error('[auth] forgot-password: reset email send failed: ' + sent.reason);
    else console.log('[auth] forgot-password: reset link emailed');
  } catch (err) {
    console.error('[auth] forgot-password delivery error: ' + (err && err.message));
  }
}

// ── POST /auth/change-password ───────────────────────────────────────────────
// Logged-in password change. RULING: requires CURRENT-password verification
// server-side (signInWithPassword against the caller's email is the GoTrue
// verification primitive); the recovery-token path (/auth/set-password) stays
// exempt — the one-time token is the proof there. Wrong current password →
// generic 401. No password material is ever logged (standing rule).
// EXEMPT from the managed lock by ruling: personal security, not business config.
router.post('/change-password', requireAuth, async function(req, res) {
  try {
    var body = req.body || {};
    var current = body.current_password;
    var next = body.new_password;
    if (typeof current !== 'string' || current.length === 0) {
      return res.status(400).json({ error: 'Current password is required.' });
    }
    if (typeof next !== 'string' || next.length < 10) {
      return res.status(400).json({ error: 'New password must be at least 10 characters.' });
    }
    if (next.length > 200) return res.status(400).json({ error: 'New password is too long.' });

    // Verify the current password. A throwaway anon-key client — never the
    // shared one — so the sign-in attempt can't disturb any other session state.
    var verifier = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, { auth: { persistSession: false } });
    var check = await verifier.auth.signInWithPassword({ email: req.user.email, password: current });
    if (check.error) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }

    var admin = getAdminAuth();
    var upd = await admin.auth.admin.updateUserById(req.user.id, { password: next });
    if (upd.error) {
      console.error('[auth] change-password update failed for user ' + req.user.id + ': ' + upd.error.message);
      return res.status(500).json({ error: 'Could not change the password. Please try again.' });
    }
    console.log('[auth] change-password: password changed for user ' + req.user.id);
    res.json({ ok: true });
  } catch (err) {
    if (err.message && err.message.indexOf('not configured') !== -1) return res.status(503).json({ error: err.message });
    console.error('[auth] change-password error:', err.message);
    res.status(500).json({ error: 'Could not change the password. Please try again.' });
  }
});

router.get('/me', requireAuth, async function(req, res) {
  try {
    var admin = getAdminClient();
    var { data, error } = await admin
      .from('user_profiles')
      .select('role, managed_by')
      .eq('user_id', req.user.id)
      .maybeSingle();
    if (error) {
      console.error('[auth] /me role lookup failed:', error.message);
      return res.status(500).json({ error: 'Could not load user profile' });
    }
    var role = (data && data.role) || 'user';
    // is_managed: does this caller have a manager (managed_by IS NOT NULL)?
    // Derived from the row already fetched — no extra query, and it defaults to
    // false when there's no profile, so it never introduces a new /me failure.
    var isManaged = !!(data && data.managed_by);
    // has_reps includes both home-team and explicitly shared closers. It drives
    // the Team landing, so a manager added as a second coach must not be sent
    // back to the personal view.
    var hasReps = false;
    var repResults = await Promise.all([
      admin.from('user_profiles').select('user_id').eq('managed_by', req.user.id),
      admin.from('manager_rep_assignments').select('rep_user_id').eq('manager_user_id', req.user.id),
    ]);
    if (repResults[0].error || repResults[1].error) {
      console.error('[auth] /me has_reps lookup failed:', (repResults[0].error || repResults[1].error).message);
    } else {
      var repIds = (repResults[0].data || []).map(function (row) { return row.user_id; });
      (repResults[1].data || []).forEach(function (row) {
        if (row && row.rep_user_id && repIds.indexOf(row.rep_user_id) === -1) repIds.push(row.rep_user_id);
      });
      hasReps = repIds.length > 0;
    }
    // This is deliberately separate from the account role. An owner who still
    // takes calls should be able to use their own Follow-Up Center, while a
    // manager without personal closer history should not see that workspace.
    var personalCloserWorkspace = false;
    try {
      personalCloserWorkspace = await hasPersonalCloserWorkspace(admin, req.user.id);
    } catch (workspaceError) {
      console.error('[auth] /me personal closer workspace lookup failed:', workspaceError.message);
    }
    res.json({ user_id: req.user.id, email: req.user.email, role: role, has_reps: hasReps, is_managed: isManaged, has_personal_closer_workspace: personalCloserWorkspace });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[auth] /me error:', err.message);
    res.status(500).json({ error: 'Failed to load user' });
  }
});

// Refresh a session token
// ── POST /auth/diag ───────────────────────────────────────────────────────────
// Client auth-diagnostics beacon (scout-auth.js). UNAUTHENTICATED on purpose —
// it fires precisely when auth may be broken (refresh failure, logout, empty
// storage at boot), so it must not depend on a valid session. It only writes to
// the server log so an overnight logout is captured in Railway logs even if no
// one is watching the browser console. Fire-and-forget: always 204, never throws.
router.post('/diag', function(req, res) {
  try {
    var s = JSON.stringify(req.body || {});
    if (s.length > 8000) s = s.slice(0, 8000) + '…[trunc]';
    console.log('[auth-diag] ' + s);
  } catch (e) {
    console.log('[auth-diag] <unloggable body>');
  }
  res.status(204).end();
});

router.post('/refresh', async function(req, res) {
  var { refresh_token, access_token } = req.body;
  if (!refresh_token) {
    return res.status(400).json({ error: 'Refresh token required' });
  }

  try {
    // After a deliberate global reset, old bundles submit only their refresh
    // token. Refuse that refresh so they clear local storage and load the new
    // dashboard at sign-in. Fresh bundles submit their current access token.
    var admin = getAdminClient();
    if (await requiresSessionReset(admin, access_token)) {
      return res.status(401).json({ error: 'Please sign in again to continue.', code: 'session_reset' });
    }
    var supabase = getSupabase();
    var { data, error } = await supabase.auth.refreshSession({ refresh_token });
    if (error) return res.status(400).json({ error: error.message });
    res.json({ user: data.user, session: data.session });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[auth] Refresh error:', err.message);
    res.status(500).json({ error: 'Token refresh failed' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Fathom OAuth integration — Scout v2.0 Phase 1
//
// Two routes implement the standard OAuth 2.0 authorization code flow against
// Fathom's endpoints (confirmed verbatim from the official fathom-typescript
// v0.0.40 SDK source — not the docs, which surfaced 404s on the relevant
// pages). We deliberately do NOT depend on the SDK: it's pre-1.0, pulls in
// Zod for runtime validation, and ships a TokenStore abstraction that fights
// our service-role+Supabase persistence model. We use its exact URLs and
// snake_case parameter names with two plain fetch() calls.
//
// State validation: the /callback route is intentionally UNAUTHENTICATED
// because Fathom redirects to it as a plain browser navigation with no
// Authorization header. Caller identity comes from a signed `state` parameter
// (HMAC-SHA256 over a {user_id, exp} payload using FATHOM_STATE_SECRET). The
// structure is a JWS-Compact-shaped `payloadB64.signatureB64` — we don't take
// a jsonwebtoken dependency since we only need symmetric HMAC and Node 20+
// gives us Buffer.toString('base64url') natively. Constant-time signature
// compare via crypto.timingSafeEqual prevents timing attacks.
// ─────────────────────────────────────────────────────────────────────────────

const FATHOM_AUTHORIZE_URL = 'https://fathom.video/external/v1/oauth2/authorize';
const FATHOM_TOKEN_URL     = 'https://fathom.video/external/v1/oauth2/token';
const FATHOM_SCOPE         = 'public_api';
const FATHOM_API_BASE_FOR_IDENTITY = 'https://api.fathom.ai/external/v1';
const { resolveFathomIdentity, identityCandidates, fetchAllPages } = require('../lib/fathom-identity');
const STATE_TTL_SECONDS    = 600;   // 10 minutes — plenty for a normal OAuth round-trip, short enough to limit replay window
const TOKEN_EXPIRY_TOLERANCE_SECONDS = 300; // 5 min — matches fathom-typescript SDK; refresh slightly early to dodge clock skew

// Lazy env-var check — throws a "not configured" error that handleConfigError
// surfaces as 503 (for /connect, which returns JSON). The /callback route
// catches its own throws and redirects instead (browser tab can't read JSON 503).
function requireFathomEnv() {
  var missing = [];
  if (!process.env.FATHOM_CLIENT_ID)     missing.push('FATHOM_CLIENT_ID');
  if (!process.env.FATHOM_CLIENT_SECRET) missing.push('FATHOM_CLIENT_SECRET');
  if (!process.env.FATHOM_REDIRECT_URI)  missing.push('FATHOM_REDIRECT_URI');
  if (!process.env.FATHOM_STATE_SECRET)  missing.push('FATHOM_STATE_SECRET');
  if (missing.length > 0) {
    throw new Error('Fathom OAuth not configured — set ' + missing.join(', ') + ' in Railway Variables.');
  }
}

function signFathomState(userId) {
  requireFathomEnv();
  var payload = {
    user_id: userId,
    exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS,
  };
  var payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  var sigB64 = crypto.createHmac('sha256', process.env.FATHOM_STATE_SECRET)
    .update(payloadB64)
    .digest('base64url');
  return payloadB64 + '.' + sigB64;
}

// Returns the parsed payload on success, null on any failure (bad format,
// bad signature, expired, malformed payload). Never throws on bad input —
// only throws if env vars are missing. Callers treat null as "reject".
function verifyFathomState(token) {
  requireFathomEnv();
  if (typeof token !== 'string' || token.indexOf('.') === -1) return null;
  var parts = token.split('.');
  if (parts.length !== 2) return null;
  var payloadB64 = parts[0];
  var sigB64 = parts[1];

  var expected = crypto.createHmac('sha256', process.env.FATHOM_STATE_SECRET)
    .update(payloadB64)
    .digest();
  var provided;
  try {
    provided = Buffer.from(sigB64, 'base64url');
  } catch (e) {
    return null;
  }
  if (provided.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(expected, provided)) return null;

  var payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (e) {
    return null;
  }
  if (!payload || typeof payload.user_id !== 'string' || typeof payload.exp !== 'number') return null;
  if (payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

// GET /auth/fathom/connect — initiate the OAuth flow. Returns { url } for the
// dashboard to open in a popup window. requireAuth ensures we know which
// user_id to bind into the state token.
router.get('/fathom/connect', requireAuth, function(req, res) {
  try {
    var state = signFathomState(req.user.id);
    var authorizeUrl = new URL(FATHOM_AUTHORIZE_URL);
    authorizeUrl.searchParams.append('client_id',     process.env.FATHOM_CLIENT_ID);
    authorizeUrl.searchParams.append('redirect_uri',  process.env.FATHOM_REDIRECT_URI);
    authorizeUrl.searchParams.append('response_type', 'code');
    authorizeUrl.searchParams.append('scope',         FATHOM_SCOPE);
    authorizeUrl.searchParams.append('state',         state);
    console.log('[auth] Fathom connect initiated for user ' + req.user.id);
    res.json({ url: authorizeUrl.toString() });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[auth] Fathom connect error:', err.message);
    res.status(500).json({ error: 'Could not start Fathom OAuth' });
  }
});

// GET /auth/fathom/callback — Fathom redirects here after the user authorizes
// in their account. NO requireAuth: the browser hits this as a plain
// navigation with no Authorization header. Caller identity is recovered from
// the signed state parameter only. Every failure path REDIRECTS — never
// returns JSON — because the destination is a browser tab. handleConfigError
// is intentionally skipped here for the same reason; a config error becomes
// `?fathom=error` like any other failure.
router.get('/fathom/callback', async function(req, res) {
  // Fathom can include an error param when the user denies or its own flow
  // fails. Handle that before attempting any token exchange — there will be
  // no code to exchange in this case.
  if (req.query.error) {
    console.warn('[auth] Fathom callback returned error: ' + String(req.query.error).slice(0, 200));
    return res.redirect('/connected?provider=fathom&status=denied');
  }

  var code = req.query.code;
  var state = req.query.state;
  if (!code || !state) {
    console.warn('[auth] Fathom callback missing code or state');
    return res.status(400).send('Missing code or state');
  }

  var userId = null;
  try {
    var payload = verifyFathomState(state);
    if (!payload) {
      console.warn('[auth] Fathom callback invalid or expired state');
      return res.status(400).send('Invalid or expired state');
    }
    userId = payload.user_id;

    // Exchange code for tokens — Fathom expects application/x-www-form-urlencoded
    // per the SDK source (NOT JSON). Param names are snake_case as confirmed.
    var tokenResp = await fetch(FATHOM_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id:     process.env.FATHOM_CLIENT_ID,
        client_secret: process.env.FATHOM_CLIENT_SECRET,
        code:          code,
        redirect_uri:  process.env.FATHOM_REDIRECT_URI,
        grant_type:    'authorization_code',
      }),
    });

    if (!tokenResp.ok) {
      var errText = await tokenResp.text();
      console.error('[auth] Fathom token exchange HTTP ' + tokenResp.status + ' for user ' + userId + ': ' + errText.slice(0, 200));
      return res.redirect('/connected?provider=fathom&status=error');
    }

    var data = await tokenResp.json();
    // Defensive type checks: don't trust upstream shape. Per the SDK's Zod
    // schema, access_token + refresh_token + expires_in are required.
    if (!data || typeof data.access_token !== 'string'
              || typeof data.refresh_token !== 'string'
              || typeof data.expires_in !== 'number') {
      console.error('[auth] Fathom token response missing required fields for user ' + userId);
      return res.redirect('/connected?provider=fathom&status=error');
    }

    var nowSec = Math.floor(Date.now() / 1000);
    var expiresAt = new Date((nowSec + data.expires_in - TOKEN_EXPIRY_TOLERANCE_SECONDS) * 1000).toISOString();
    var nowIso = new Date().toISOString();

    var admin = getAdminClient();

    /* ⚠⚠ A NEW CONNECTION BACKDATES 30 DAYS ONLY (Justin, 2026-08-24). Before
       this, a first Fathom sync omitted `created_after` entirely and pulled
       until the page cap — up to 200 calls of unbounded history, which nobody
       chose. 30 days is now the DEFAULT, not the limit: the History picker in
       Account -> Connections still offers 90 days and all time, so anyone can
       deliberately pull further back afterwards.

       ⚠ ONLY ON A CONNECTION THAT HAS NO WINDOW YET. This is an upsert, so
       writing '30d' unconditionally would silently reset the choice of anyone
       RECONNECTING — Josh picked 'all' today, and a reconnect would quietly
       narrow him back to a month with nothing on screen to say so. */
    var existingWin = await admin.from('fathom_connections')
      .select('sync_window').eq('user_id', userId).maybeSingle();
    var keepWindow = (!existingWin.error && existingWin.data && existingWin.data.sync_window) || null;
    var boughtBackdate = false;
    if (!keepWindow) boughtBackdate = await claimBackdateEntitlement(admin, userId);

    var upsert = await admin
      .from('fathom_connections')
      .upsert({
        sync_window:      keepWindow || (boughtBackdate ? '30d' : 'none'),
        user_id:          userId,
        access_token:     data.access_token,
        refresh_token:    data.refresh_token,
        expires_at:       expiresAt,
        scope:            data.scope || FATHOM_SCOPE,
        connected_at:     nowIso,
        last_sync_status: null,  // clear any stale error state from a prior broken connection
        last_sync_error:  null,
        updated_at:       nowIso,
      }, { onConflict: 'user_id' });

    if (upsert.error) {
      console.error('[auth] Fathom connection upsert failed for user ' + userId + ': ' + upsert.error.message);
      return res.redirect('/connected?provider=fathom&status=error');
    }

    console.log('[auth] Fathom connection stored for user ' + userId + ' (expires_in=' + data.expires_in + 's)');

    /* ⚠⚠ TRY TO CAPTURE THE IDENTITY WITHOUT ASKING (Justin's challenge).
       Probed live: Fathom has NO identity endpoint (/me, /users/me, /user,
       /account, /whoami, /oauth/userinfo all 404) and its OAuth is
       `scope=public_api`, not OIDC — no id_token, no userinfo. The token is
       WORKSPACE-scoped: one unfiltered /meetings page returned 5 different
       people's recordings, so `recorded_by[]` is genuinely required.

       ⚠ But /team_members DOES list the workspace, so when the Scout login
       email is EXACTLY one of them, that is the answer and the prompt is pure
       friction. Exact equality only — a wrong match would sync a DIFFERENT
       PERSON'S calls into this account.

       ⚠ Best-effort and non-fatal: a failure here must never break a
       successful connection. The picker remains the fallback. */
    try {
      /* ⚠⚠ EVERY PAGE, NOT THE FIRST. /team_members is paginated ten at a
         time; this workspace has 32 members across 4 pages and Nathan was #11.
         Reading page one and answering no_match is what sent him to the
         picker. */
      var authHeaders = { Authorization: 'Bearer ' + data.access_token, Accept: 'application/json' };
      var tmItems = await fetchAllPages(FATHOM_API_BASE_FOR_IDENTITY + '/team_members', authHeaders);
      {
        var tmJson = { items: tmItems };
        // The Scout account's own email — the state JWT carries only the id.
        var who = await admin.auth.admin.getUserById(userId);
        var scoutEmail = (who && who.data && who.data.user && who.data.user.email) || null;
        /* ⚠⚠ TWO SOURCES. /team_members returned TEN people and did not list
           Nathan, so this said no_match and the picker asked — and the picker
           ranked by busiest recorder, offering another closer first. His own
           address was in `recorded_by` on /meetings all along. Merging the two
           candidate lists is what stops that question being asked at all.
           ⚠ Best-effort: if the meetings page fails we still resolve from
           team_members exactly as before. */
        var meetingItems = [];
        try {
          var mres = await fetch(FATHOM_API_BASE_FOR_IDENTITY + '/meetings', { headers: authHeaders });
          if (mres.ok) {
            var mjson = await mres.json();
            meetingItems = (mjson && (mjson.items || mjson.data)) || [];
          }
        } catch (mErr) {
          console.warn('[auth] identity: meetings probe failed for user ' + userId + ': ' + (mErr.message || 'unknown'));
        }
        var candidates = identityCandidates(tmItems, meetingItems);
        var hit = resolveFathomIdentity(scoutEmail, candidates);
        if (hit.email) {
          await admin.from('fathom_connections')
            .update({ fathom_email: hit.email, updated_at: new Date().toISOString() })
            .eq('user_id', userId);
          console.log('[auth] Fathom identity auto-captured for user ' + userId
            + ' (source=' + hit.source + ', candidates=' + candidates.length + ')');
        } else {
          console.log('[auth] Fathom identity not auto-resolvable for user ' + userId
            + ' (' + hit.reason + ', candidates=' + candidates.length + ') — the picker will ask');
        }
      }
    } catch (idErr) {
      console.error('[auth] Fathom identity auto-capture failed for user ' + userId + ': ' + (idErr.message || 'unknown'));
    }

    return res.redirect('/connected?provider=fathom&status=connected');
  } catch (err) {
    console.error('[auth] Fathom callback fatal for user ' + (userId || 'unknown') + ':', err.message);
    return res.redirect('/connected?provider=fathom&status=error');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Zoom OAuth (sub-stage 1) — mirrors the Fathom connect/callback shape. Writes
// to the unified call_connections table (provider='zoom'). Reuses the same
// HMAC state signer (FATHOM_STATE_SECRET) — state only proves user identity,
// and the callback path is provider-specific, so no new secret is needed.
// Zoom user-managed OAuth: Basic-auth token endpoint, redirect fixed to
// ZOOM_REDIRECT_URI (https://www.scoutsystems.io/auth/zoom/callback).
// ─────────────────────────────────────────────────────────────────────────────
const zoomClient = require('../lib/zoom-client');
const callConnections = require('../lib/call-connections');

function requireZoomEnv() {
  var missing = [];
  if (!process.env.ZOOM_CLIENT_ID)      missing.push('ZOOM_CLIENT_ID');
  if (!process.env.ZOOM_CLIENT_SECRET)  missing.push('ZOOM_CLIENT_SECRET');
  if (!process.env.ZOOM_REDIRECT_URI)   missing.push('ZOOM_REDIRECT_URI');
  if (!process.env.FATHOM_STATE_SECRET) missing.push('FATHOM_STATE_SECRET'); // shared state signer
  if (missing.length > 0) throw new Error('Zoom OAuth not configured — set ' + missing.join(', ') + ' in Railway Variables.');
}

// Best-effort Zoom account identity (email for display, id for deauthorization
// targeting). Never fails the connect — returns {email:null,id:null} on error.
async function fetchZoomAccountInfo(accessToken) {
  try {
    var r = await fetch('https://api.zoom.us/v2/users/me', { headers: { 'Authorization': 'Bearer ' + accessToken } });
    if (!r.ok) return { email: null, id: null };
    var b = await r.json();
    return {
      email: (b && typeof b.email === 'string') ? b.email : null,
      id:    (b && typeof b.id === 'string') ? b.id : null,
    };
  } catch (e) { return { email: null, id: null }; }
}

// GET /auth/zoom/connect — returns { url } for the dashboard popup.
router.get('/zoom/connect', requireAuth, function(req, res) {
  try {
    requireZoomEnv();
    var state = signFathomState(req.user.id); // shared signer
    var url = zoomClient.buildAuthorizeUrl(process.env.ZOOM_CLIENT_ID, process.env.ZOOM_REDIRECT_URI, state);
    console.log('[auth] Zoom connect initiated for user ' + req.user.id);
    res.json({ url: url });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[auth] Zoom connect error:', err.message);
    res.status(500).json({ error: 'Could not start Zoom OAuth' });
  }
});

// GET /auth/zoom/callback — Zoom redirects here (plain browser nav, no auth
// header). Identity from the signed state only. Every failure REDIRECTS.
router.get('/zoom/callback', async function(req, res) {
  if (req.query.error) {
    console.warn('[auth] Zoom callback returned error: ' + String(req.query.error).slice(0, 200));
    return res.redirect('/connected?provider=zoom&status=denied');
  }
  var code = req.query.code;
  var state = req.query.state;
  if (!code || !state) return res.status(400).send('Missing code or state');

  var userId = null;
  try {
    requireZoomEnv();
    var payload = verifyFathomState(state);
    if (!payload) return res.status(400).send('Invalid or expired state');
    userId = payload.user_id;

    var data;
    try {
      data = await zoomClient.exchangeCode(code, process.env.ZOOM_REDIRECT_URI);
    } catch (exErr) {
      console.error('[auth] Zoom token exchange failed for user ' + userId + ': ' + exErr.message);
      return res.redirect('/connected?provider=zoom&status=error');
    }

    var nowSec = Math.floor(Date.now() / 1000);
    var expiresAt = new Date((nowSec + data.expires_in - TOKEN_EXPIRY_TOLERANCE_SECONDS) * 1000).toISOString();
    var zoomInfo = await fetchZoomAccountInfo(data.access_token);
    var email = zoomInfo.email;

    var admin = getAdminClient();
    var priorZoom = await admin.from('call_connections').select('initial_history_from')
      .eq('user_id', userId).eq('provider', 'zoom').maybeSingle();
    var initialHistoryFrom = priorZoom.data && priorZoom.data.initial_history_from;
    if (!initialHistoryFrom) {
      var zoomBackdate = await claimBackdateEntitlement(admin, userId);
      initialHistoryFrom = new Date(Date.now() - (zoomBackdate ? 30 : 0) * 86400000).toISOString();
    }

    // Guard: one Zoom account maps to at most one Scout user. If this Zoom
    // account (by email) is already connected to a DIFFERENT user, reject —
    // otherwise a shared/auto-approved Zoom session could silently re-pair to
    // the wrong Scout login. Reconnecting to the SAME user is allowed (upsert).
    // Skipped when email is null (best-effort fetch failed — can't dedup).
    if (email) {
      var existing = await admin.from('call_connections')
        .select('user_id').eq('provider', 'zoom').eq('external_account_email', email).maybeSingle();
      if (!existing.error && existing.data && existing.data.user_id !== userId) {
        console.warn('[auth] Zoom account ' + email + ' already linked to another Scout user — rejecting connect for ' + userId);
        return res.redirect('/connected?provider=zoom&status=already_linked');
      }
    }

    try {
      await callConnections.upsertConnection(admin, {
        user_id:                userId,
        provider:               'zoom',
        access_token:           data.access_token,
        refresh_token:          data.refresh_token,
        expires_at:             expiresAt,
        scope:                  data.scope || null,
        external_account_email: email,
        external_account_id:    zoomInfo.id,
        initial_history_from:   initialHistoryFrom,
        connected_at:           new Date().toISOString(),
        last_sync_status:       null,
        last_sync_error:        null,
      });
    } catch (upErr) {
      console.error('[auth] Zoom connection upsert failed for user ' + userId + ': ' + upErr.message);
      return res.redirect('/connected?provider=zoom&status=error');
    }

    console.log('[auth] Zoom connection stored for user ' + userId + ' (expires_in=' + data.expires_in + 's, email=' + (email ? 'set' : 'null') + ')');
    return res.redirect('/connected?provider=zoom&status=connected');
  } catch (err) {
    console.error('[auth] Zoom callback fatal for user ' + (userId || 'unknown') + ':', err.message);
    return res.redirect('/connected?provider=zoom&status=error');
  }
});

module.exports = router;
