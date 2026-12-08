const { findMissedSignalPairs, pairSentence } = require('../lib/missed-signal-pair');   // H722
const express = require('express');
const { CHUNK } = require('../lib/chunk');   // ⚠ the one `.in()` chunk size (③-6) — never a literal here
const { createClient } = require('@supabase/supabase-js');
const { requireAuth } = require('../middleware/auth');
const { outdatedCallIds } = require('../lib/grading-backlog');
const { atMostThreeSentences } = require('../lib/three-sentence-summary');

var router = express.Router();

// ─────────────────────────────────────────────────────────────────────────────
// Scout v2.0 Phase 1 — Fathom sync routes
//
// Two routes:
//   GET /fathom/sync   — requireAuth. Refreshes the caller's access token if
//                        expired, then paginates GET https://api.fathom.ai
//                        /external/v1/meetings?created_after=<last_sync_at>
//                        and INSERTs new calls into fathom_calls. Returns
//                        { synced: N }.
//   GET /fathom/status — requireAuth. Returns the caller's connection
//                        metadata + total synced call count for the
//                        dashboard's Fathom connection strip.
//
// Domain note: OAuth flows through `fathom.video/external/v1/*` (auth.js)
// but the API itself lives at `api.fathom.ai/external/v1/*`. Both URLs are
// confirmed verbatim from the fathom-typescript v0.0.40 SDK source — the
// public docs surfaced 404s on the relevant pages, so SDK source is the
// source of truth here too.
// ─────────────────────────────────────────────────────────────────────────────

const FATHOM_API_BASE   = 'https://api.fathom.ai/external/v1';
const syncWindow = require('../lib/sync-window');
var { classifyFailure } = require('../lib/failure-class');
const { applyDuplicateSuppression } = require('../lib/duplicate-calls');
const prospectIdentity = require('../lib/prospect-identity');   // H700: capture invitees + title segment at sync
const FATHOM_TOKEN_URL  = 'https://fathom.video/external/v1/oauth2/token';
const TOKEN_EXPIRY_TOLERANCE_SECONDS = 300; // 5 min — matches OAuth route + SDK
const MAX_PAGES         = 20;   // legacy default; lib/sync-window scales it per choice   // safety cap; 20 pages * Fathom page size ≈ enough for any realistic user
// LIMITATION (Phase 1): when a user has more calls than MAX_PAGES * Fathom's
// page size in their FIRST sync (last_sync_at = null), the older tail may be
// missed depending on Fathom's sort order. We do not currently persist the
// cursor across sync runs — so we can't resume mid-walk. The response field
// `truncated: true` signals this case; the dashboard can prompt re-sync.
// Phase 1.5 (cron + cursor persistence) handles this properly. Acceptable
// for Phase 1 because steady-state syncs (with last_sync_at set) almost
// never exceed a single page worth of new calls.
const RECONNECT_HINT    = 'Fathom rejected the refresh token. Please reconnect Fathom from the dashboard.';

// Service-role client: same lazy pattern used in kb.js / me.js. Per-router so
// each can carry its own [tag] in error messages without sharing state.
var _admin = null;
function getAdminClient() {
  if (_admin) return _admin;
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Supabase admin not configured — missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY (set in Railway Variables).');
  }
  _admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  return _admin;
}

function handleConfigError(err, res) {
  if (err.message && err.message.indexOf('not configured') !== -1) {
    console.error('[fathom] Config error:', err.message);
    res.status(503).json({ error: err.message });
    return true;
  }
  return false;
}

// Sync uses only client_id + client_secret (for token refresh). Redirect URI
// and state secret are OAuth-flow-only — checking them here would surface
// false 503s when those vars happen to be unset but sync would otherwise work.
function requireFathomEnv() {
  var missing = [];
  if (!process.env.FATHOM_CLIENT_ID)     missing.push('FATHOM_CLIENT_ID');
  if (!process.env.FATHOM_CLIENT_SECRET) missing.push('FATHOM_CLIENT_SECRET');
  if (missing.length > 0) {
    throw new Error('Fathom OAuth not configured — missing: ' + missing.join(', ') + ' (set in Railway Variables).');
  }
}

// Refresh an expired access token. Fathom refresh tokens are single-use per
// the SDK source — every refresh returns a NEW refresh_token that we MUST
// persist alongside the new access_token in the same UPDATE. Returns the
// fresh access token on success; throws on failure (caller surfaces).
//
// If Fathom rejects the refresh token (HTTP 4xx), we mark the connection
// with last_sync_status='error' and a reconnect hint so the dashboard UI can
// route the user back through OAuth. We do NOT delete the row — that would
// erase a working connection on a transient Fathom outage.
async function refreshFathomToken(admin, userId, conn) {
  requireFathomEnv();
  var resp;
  try {
    resp = await fetch(FATHOM_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id:     process.env.FATHOM_CLIENT_ID,
        client_secret: process.env.FATHOM_CLIENT_SECRET,
        refresh_token: conn.refresh_token,
        grant_type:    'refresh_token',
      }),
    });
  } catch (err) {
    var netReason = 'refresh_failed: network — ' + String(err.message || 'unknown').slice(0, 120);
    await markConnectionError(admin, userId, netReason);
    throw new Error(netReason);
  }

  if (!resp.ok) {
    var bodyText = '';
    try { bodyText = await resp.text(); } catch (e) { /* ignore */ }
    // 4xx from Fathom on a refresh almost always means the refresh token is
    // dead (revoked, expired beyond TTL, or already used). 5xx is transient.
    // Both get the same treatment: mark error, surface to caller. The dashboard
    // distinguishes them by showing the reconnect hint when status >= 400 < 500.
    var statusReason = resp.status >= 400 && resp.status < 500
      ? 'refresh_failed: ' + resp.status + ' — ' + RECONNECT_HINT
      : 'refresh_failed: HTTP ' + resp.status + ' (transient)';
    await markConnectionError(admin, userId, statusReason + ' — body=' + bodyText.slice(0, 100));
    throw new Error(statusReason);
  }

  var data;
  try {
    data = await resp.json();
  } catch (err) {
    var parseReason = 'refresh_failed: invalid JSON response';
    await markConnectionError(admin, userId, parseReason);
    throw new Error(parseReason);
  }

  if (!data || typeof data.access_token !== 'string'
            || typeof data.refresh_token !== 'string'
            || typeof data.expires_in !== 'number') {
    var shapeReason = 'refresh_failed: response missing required fields';
    await markConnectionError(admin, userId, shapeReason);
    throw new Error(shapeReason);
  }

  var nowSec = Math.floor(Date.now() / 1000);
  var expiresAt = new Date((nowSec + data.expires_in - TOKEN_EXPIRY_TOLERANCE_SECONDS) * 1000).toISOString();
  var nowIso = new Date().toISOString();

  // CRITICAL: persist the NEW refresh_token. Fathom invalidates the old one
  // immediately on use, so dropping this UPDATE would brick the connection
  // on the next refresh attempt.
  var update = await admin
    .from('fathom_connections')
    .update({
      access_token:  data.access_token,
      refresh_token: data.refresh_token,
      expires_at:    expiresAt,
      updated_at:    nowIso,
    })
    .eq('user_id', userId);
  if (update.error) {
    var dbReason = 'refresh_failed: DB write — ' + update.error.message;
    await markConnectionError(admin, userId, dbReason);
    throw new Error(dbReason);
  }

  return data.access_token;
}

async function markConnectionError(admin, userId, reason) {
  try {
    await admin
      .from('fathom_connections')
      .update({
        last_sync_status: 'error',
        last_sync_error:  String(reason).slice(0, 500),
        updated_at:       new Date().toISOString(),
      })
      .eq('user_id', userId);
  } catch (err) {
    // Defensive — if even the error-marking fails, log and move on. The
    // caller has already failed; we don't want to mask the original error.
    console.error('[fathom] markConnectionError failed for user ' + userId + ':', err.message);
  }
}

// Returns a valid access token, refreshing if the stored one is expired or
// within the 5-min tolerance window. Caller catches and surfaces errors.
async function getValidAccessToken(admin, userId, conn) {
  var nowSec = Math.floor(Date.now() / 1000);
  var needsRefresh = !conn.expires_at
    || new Date(conn.expires_at).getTime() / 1000 < nowSec + TOKEN_EXPIRY_TOLERANCE_SECONDS;
  if (!needsRefresh) {
    return conn.access_token;
  }
  return await refreshFathomToken(admin, userId, conn);
}

// One page of meetings. Returns the parsed shape { items, next_cursor } or
// throws on any network / shape failure. Auth is Bearer per OAuth 2.0
// convention (SDK source uses `bearerAuth: token`).
//
// includeTranscript / includeHighlights default to false to preserve the
// /sync route's behavior (it only needs metadata for upserting new rows).
// The analysis worker calls this with both = true to get the full meeting
// payload Claude needs to grade and extract highlights from.
/* Pull the numeric meeting id out of a conferencing join URL.
   ⚠ Returns null rather than guessing — a wrong id would join an event to the
   wrong call, and a wrong pairing silently converts a no-show into a taken call,
   which is the one number this feature exists to produce. */
function meetingIdFromUrl(u) {
  if (typeof u !== 'string' || !u) return null;
  var m = u.match(/\/j\/(\d{9,})/);
  return m ? m[1] : null;
}

async function fetchMeetingsPage(accessToken, cursor, createdAfter, includeTranscript, includeHighlights, recordedBy) {
  var url = new URL(FATHOM_API_BASE + '/meetings');
  if (createdAfter)       url.searchParams.append('created_after',      createdAfter);
  if (cursor)             url.searchParams.append('cursor',             cursor);
  if (includeTranscript)  url.searchParams.append('include_transcript', 'true');
  if (includeHighlights)  url.searchParams.append('include_highlights', 'true');

  // recorded_by[] is Fathom's server-side owner filter — meetings recorded by
  // the given email. WITHOUT it, /meetings returns the entire team workspace's
  // recordings (there is no implicit per-user scoping on an OAuth token).
  // Appended manually to keep the brackets literal (recorded_by[]=email, the
  // SDK's on-the-wire form); URLSearchParams would percent-encode them to
  // %5B%5D. The email value is URL-encoded. `recordedBy` may be a single email
  // string or an array of emails (one recorded_by[] per address).
  var urlStr = url.toString();
  if (recordedBy) {
    var emails = Array.isArray(recordedBy) ? recordedBy : [recordedBy];
    for (var e = 0; e < emails.length; e++) {
      if (!emails[e]) continue;
      urlStr += (urlStr.indexOf('?') === -1 ? '?' : '&') + 'recorded_by[]=' + encodeURIComponent(emails[e]);
    }
  }

  var resp = await fetch(urlStr, {
    method:  'GET',
    headers: {
      'Authorization': 'Bearer ' + accessToken,
      'Accept':        'application/json',
    },
  });

  if (!resp.ok) {
    var bodyText = '';
    try { bodyText = await resp.text(); } catch (e) { /* ignore */ }
    throw new Error('meetings_fetch_failed: HTTP ' + resp.status + ' — ' + bodyText.slice(0, 200));
  }

  var data;
  try {
    data = await resp.json();
  } catch (err) {
    throw new Error('meetings_fetch_failed: invalid JSON response');
  }
  if (!data || !Array.isArray(data.items)) {
    throw new Error('meetings_fetch_failed: response missing items array');
  }
  return data;
}

// One recording's transcript via the dedicated /recordings/{id}/transcript
// endpoint. OAuth apps CANNOT use ?include_transcript=true on /meetings — for
// OAuth-scoped tokens that param is silently ignored, so the meeting payload
// comes back with NO transcript and the analysis worker would see zero turns.
// This sync-mode call (no destination_url param) returns the transcript array
// inline in the response body. Auth is Bearer, same pattern as
// fetchMeetingsPage. Returns response.transcript; throws on non-200 or a
// missing/invalid transcript field. Errors logged with the [fathom] prefix.
async function fetchRecordingTranscript(accessToken, recordingId) {
  var url = FATHOM_API_BASE + '/recordings/' + encodeURIComponent(recordingId) + '/transcript';

  var resp = await fetch(url, {
    method:  'GET',
    headers: {
      'Authorization': 'Bearer ' + accessToken,
      'Accept':        'application/json',
    },
  });

  if (!resp.ok) {
    var bodyText = '';
    try { bodyText = await resp.text(); } catch (e) { /* ignore */ }
    /* ⚠ THE STATUS AND Retry-After ARE CARRIED IN THE MESSAGE ON PURPOSE. This
       is the only channel the worker has for telling a TEMPORARY refusal (429 /
       5xx) from a permanent one — lib/fathom-retry.js reads them back out. Before
       this, every non-OK response looked identical downstream and a single 429
       marked the call errored forever. Do not shorten this string. */
    var retryAfter = '';
    try {
      var ra = resp.headers && resp.headers.get && resp.headers.get('retry-after');
      if (ra && /^\d+$/.test(String(ra).trim())) retryAfter = ' retry_after=' + String(ra).trim();
    } catch (e) { /* header access must never break the error path */ }
    console.error('[fathom] transcript fetch failed for recording ' + recordingId + ': HTTP ' + resp.status + retryAfter + ' — ' + bodyText.slice(0, 200));
    throw new Error('transcript_fetch_failed: HTTP ' + resp.status + ' — ' + bodyText.slice(0, 200) + retryAfter);
  }

  var data;
  try {
    data = await resp.json();
  } catch (err) {
    console.error('[fathom] transcript fetch returned invalid JSON for recording ' + recordingId);
    throw new Error('transcript_fetch_failed: invalid JSON response');
  }
  if (!data || !Array.isArray(data.transcript)) {
    console.error('[fathom] transcript fetch response missing transcript array for recording ' + recordingId);
    throw new Error('transcript_fetch_failed: response missing transcript array');
  }
  return data.transcript;
}

// Map a Fathom Meeting object → fathom_calls row. Returns null if the
// meeting is malformed enough that we can't safely insert it (no recording_id).
// transcript_url stays NULL — Fathom returns transcripts inline via
// ?include_transcript=true, not as a separate URL. Schema column kept for
// a future Scout-hosted transcript copy.
function meetingToRow(userId, m) {
  if (!m || (typeof m.recording_id !== 'number' && typeof m.recording_id !== 'string')) return null;
  var startTime = m.recording_start_time || null;
  var endTime   = m.recording_end_time   || null;
  var durationSeconds = null;
  if (startTime && endTime) {
    var startMs = new Date(startTime).getTime();
    var endMs   = new Date(endTime).getTime();
    if (!isNaN(startMs) && !isNaN(endMs) && endMs >= startMs) {
      var raw = Math.floor((endMs - startMs) / 1000);
      // Sanity cap at 8 hours. Corrupt recording_end_time values surface in
      // real Fathom data (the demo recording shipped with the Justin account
      // came back with duration ~95M seconds = ~3 years — endTime was set to
      // the present moment while startTime was the 2021 demo recording).
      // Null is honest — it tells the dashboard "we don't know" — rather
      // than letting a fake 3-year call pollute aggregates.
      durationSeconds = (raw > 28800) ? null : raw;
    }
  }
  return {
    user_id:          userId,
    fathom_call_id:   String(m.recording_id),
    /* ⚠ VERIFIED ON A LIVE PAYLOAD, not assumed: Fathom returns `meeting_url`
       on 10/10 of Josh's meetings, every one a *.zoom.us link containing
       /j/<numeric id>. That id is the SAME key a Google Calendar invite carries,
       so Fathom calls are exactly joinable to events — the heuristic is the edge
       case, not the only case. We simply were not storing it. */
    meeting_id:       meetingIdFromUrl(m.meeting_url),
    title:            (m.meeting_title && String(m.meeting_title).trim()) || (m.title && String(m.title).trim()) || null,
    recording_url:    (typeof m.url === 'string' && m.url) || null,
    transcript_url:   null,  // Fathom inline-only — see comment above
    duration_seconds: durationSeconds,
    call_date:        startTime || m.created_at || null,
    /* ⚠⚠ WHO WE FETCHED THIS AS. Migration 058, after the Nathan incident:
       41 of one closer's calls were ingested into another's account and NOTHING
       could detect it, because a row carried no record of the identity that
       pulled it. With this stamped, "calls whose recorder is not the owner's
       identity" is a one-query audit that must read zero.
       ⚠ It is Fathom's OWN value for the row, not our filter argument — if the
       two ever disagree that is itself the thing worth seeing. */
    recorded_by:      (m.recorded_by && typeof m.recorded_by.email === 'string' && m.recorded_by.email) || null,
    /* ⚠ H700 — THE PROSPECT-NAME LIFT, STEP 1: store the exact identity that already
       arrives. The invitee list is Fathom's own (name, email, is_external…); the
       title segment is the last "|" part verbatim. Captured, never resolved: no
       grouping, merge or rate reads either yet. NULL = not received. The upsert
       below is ignoreDuplicates, so existing rows are untouched — new calls only
       by construction, no refresh, no backfill. */
    calendar_invitees:  prospectIdentity.inviteesFromMeeting(m),
    title_name_segment: prospectIdentity.titleNameSegment((m.meeting_title && String(m.meeting_title)) || (m.title && String(m.title)) || null),
    sync_status:      'pending',
  };
}

// ── GET /fathom/sync ─────────────────────────────────────────────────────────
// Manual sync trigger from the dashboard's "Sync now" button (Phase 1 ships
// manual-only; cron added in Phase 1.5). Refreshes the access token if
// needed, paginates Fathom's /meetings endpoint filtered by created_after,
// inserts new rows into fathom_calls with ON CONFLICT DO NOTHING, updates
// last_sync_at on the connection row, returns { synced: N }.
// Core per-user sync. Takes an already-loaded connection row (access_token,
// refresh_token, expires_at, last_sync_at, fathom_email) and does token refresh
// → paginate /meetings → upsert new fathom_calls → update connection status →
// fire-and-forget analysis of NEWLY-inserted rows. Returns a result object
// instead of touching res, so both the authed /sync route AND the cron
// /sync-all endpoint can reuse it identically.
//
// The synced_unanalyzed holdback is respected for free: the upsert is ON
// CONFLICT DO NOTHING, so held rows are never re-inserted and thus never land
// in newCallIds — only genuinely NEW calls (which arrive as sync_status='pending'
// via meetingToRow) get analysis dispatched.
//
// Result shapes:
//   { ok:true, synced, fetched, malformed, pages, truncated, dispatched }
//   { ok:false, kind:'needs_identity' }
//   { ok:false, kind:'refresh_failed'|'fetch_failed'|'insert_failed', error }
async function syncUserCalls(admin, userId, conn, opts) {
  // Identity gate — without the recorded_by[] email a sync would pull the whole
  // team workspace, so refuse and signal the dashboard to prompt for it.
  if (!conn.fathom_email) {
    console.log('[fathom] sync blocked for user ' + userId + ': fathom_email not set (needs_identity)');
    return { ok: false, kind: 'needs_identity' };
  }

  // Valid access token (refreshFathomToken throws if Fathom rejects the refresh).
  var accessToken;
  try {
    accessToken = await getValidAccessToken(admin, userId, conn);
  } catch (refreshErr) {
    console.error('[fathom] sync refresh failed for user ' + userId + ': ' + refreshErr.message);
    return { ok: false, kind: 'refresh_failed', error: refreshErr.message };
  }

  // Paginate /meetings. created_after = last_sync_at; first sync fetches all.
  var cursor = null;
  var pageCount = 0;
  var allRows = [];
  var malformedCount = 0;

  /* ⚠⚠ THE FIRST SYNC'S REACH IS THE USER'S CHOICE, AND THE PAGE CAP MUST
     SCALE WITH IT. Fathom's page size is hard-coded at 10 and ignores `limit`,
     so the old flat MAX_PAGES=20 was a hard 200-CALL ceiling — Josh received
     exactly 200 (38 days) and 360 of his calls were silently unreachable.
     Offering "All time" on a 20-page cap would be a lie.

     ⚠ `historyMode` is the backfill: it IGNORES last_sync_at deliberately.
     Once the first sync stamps last_sync_at, every normal sync passes
     created_after=last_sync_at and can therefore only ever fetch NEWER calls —
     the older tail is permanently unreachable, which is why "run sync again to
     fetch the rest" was false. Inserts are ON CONFLICT DO NOTHING, so
     re-walking known calls is harmless. */
  var win = conn.sync_window || null;
  var historyMode = !!(opts && opts.history);
  var firstSync = !conn.last_sync_at;
  var createdAfter = (historyMode || firstSync)
    ? syncWindow.createdAfterFor(win, Date.now())
    : conn.last_sync_at;
  var pageCap = (historyMode || firstSync) ? syncWindow.pageCapFor(win) : MAX_PAGES;

  try {
    while (pageCount < pageCap) {
      var page = await fetchMeetingsPage(accessToken, cursor, createdAfter, false, false, conn.fathom_email);
      for (var i = 0; i < page.items.length; i++) {
        var row = meetingToRow(userId, page.items[i]);
        if (row) allRows.push(row);
        else malformedCount += 1;
      }
      cursor = (typeof page.next_cursor === 'string' && page.next_cursor) ? page.next_cursor : null;
      pageCount += 1;
      if (!cursor) break;
    }
  } catch (fetchErr) {
    await markConnectionError(admin, userId, fetchErr.message);
    console.error('[fathom] sync fetch failed for user ' + userId + ': ' + fetchErr.message);
    return { ok: false, kind: 'fetch_failed', error: fetchErr.message };
  }
  var hitPageCap = cursor !== null;  // pagination didn't finish naturally

  // Upsert with ignoreDuplicates → INSERT ... ON CONFLICT DO NOTHING. Idempotent.
  var insertedCount = 0;
  var insertResult = null;
  if (allRows.length > 0) {
    insertResult = await admin
      .from('fathom_calls')
      .upsert(allRows, { onConflict: 'user_id,fathom_call_id', ignoreDuplicates: true })
      .select('id, call_date');
    if (insertResult.error) {
      var insReason = 'sync_failed: DB insert — ' + insertResult.error.message;
      await markConnectionError(admin, userId, insReason);
      console.error('[fathom] sync insert failed for user ' + userId + ': ' + insertResult.error.message);
      return { ok: false, kind: 'insert_failed', error: insertResult.error.message };
    }
    // .select('id') after ignoreDuplicates returns only newly-inserted rows.
    insertedCount = (insertResult.data || []).length;
  }

  // Mark connection success.
  var nowIso = new Date().toISOString();
  var statusUpdate = await admin
    .from('fathom_connections')
    /* ⚠⚠ WHAT THE SYNC ACTUALLY DID — the fact that answered a live ticket and
       existed only in a Railway log that does not survive a restart. `fetched>0
       inserted=0` is the whole "it says connected and nothing happened" case,
       and without it a support answer needs a human reading logs. */
    .update({ last_sync_at: nowIso, last_sync_status: 'ok', last_sync_error: null, updated_at: nowIso,
              last_sync_fetched: allRows.length, last_sync_inserted: insertedCount })
    .eq('user_id', userId);
  if (statusUpdate.error) {
    // Calls saved but status row didn't update — log; the next sync fixes it.
    console.error('[fathom] sync status update failed for user ' + userId + ': ' + statusUpdate.error.message);
  }

  // Fire-and-forget post-sync analysis of the NEW rows only. Sequential (rate
  // limits + predictable ordering), lazy-required to dodge the fathom↔worker
  // circular dependency, per-call errors caught. Detached — not durable across a
  // Railway restart (bounded batches keep the blast radius small).
  // FD-4 cap — FIRST SYNC ONLY: on connect (last_sync_at null) auto-analyze only
  // the newest FIRST_SYNC_ANALYZE_CAP of a large backlog (rest stay pending for the
  // Update-analyses backfill). On steady-state syncs (last_sync_at set) analyze
  // EVERY new call — a per-run cap would silently drop a busy day's calls past #20.
  var newRows = (insertResult && insertResult.data) || [];
  /* ⚠⚠ THE GRADING CAP MUST HOLD ON A HISTORY PULL. `callIdsToAnalyze` treats a
     non-null last_sync_at as steady state and grades EVERY new row — correct
     for a normal sync, where the window is naturally bounded by real call
     volume, and catastrophic for a backfill: pulling 560 calls would fire 560
     analyses. Passing null makes a history pull use the FIRST-SYNC cap, so the
     user gets their whole library and the newest 20 graded, exactly as the UI
     promises. Pulling calls and grading calls stay separate. */
  /* ⚠ Suppress cross-provider duplicates BEFORE dispatching analyses, so a
     duplicate is never graded — grading one costs two Claude calls and puts a
     second set of highlights against a meeting that already has them. */
  await applyDuplicateSuppression(admin, userId);

  var newCallIds = callIdsToAnalyze(newRows, historyMode ? null : conn.last_sync_at, FIRST_SYNC_ANALYZE_CAP);
  // ⚠ Separate write — the cap lands after the status update. See zoom.js.
  await admin.from('fathom_connections').update({ last_sync_analyzed: newCallIds.length })
    .eq('user_id', userId);
  if (newRows.length > newCallIds.length) {
    console.log('[fathom] sync: first-sync backlog — capped auto-analysis to newest ' + newCallIds.length + ' of ' + newRows.length + ' new calls for user ' + userId + ' (rest stay pending for backfill)');
  }
  if (newCallIds.length > 0) {
    (async function() {
      try {
        var analyzeCall = require('../lib/analysis-worker').analyzeCall;
        for (var i = 0; i < newCallIds.length; i++) {
          try {
            await analyzeCall(newCallIds[i], userId);
          } catch (innerErr) {
            console.error('[fathom] analyzeCall failed for call ' + newCallIds[i] + ' (user=' + userId + '): ' + (innerErr.message || 'unknown'));
          }
        }
        /* ⚠⚠ WARM AFTER THE DRAIN. The recommendations warm-up used to run
           inside sync-all right after these calls were DISPATCHED, so it
           warmed a key these analyses then changed. The last loop to finish
           (no live claim left) warms; the others step aside. lib/warm-after-drain.js */
        await require('../lib/warm-after-drain').warmWhenDrained(admin);
      } catch (outerErr) {
        console.error('[fathom] background analysis loop error (user=' + userId + '): ' + (outerErr.message || 'unknown'));
      }
    })();
  }

  console.log('[fathom] Sync complete for user ' + userId + ': fetched=' + allRows.length + ' inserted=' + insertedCount + ' malformed=' + malformedCount + ' pages=' + pageCount + (hitPageCap ? ' (CAPPED — more available)' : '') + (newCallIds.length > 0 ? ' analysis_dispatched=' + newCallIds.length : ''));
  return {
    ok: true,
    synced: insertedCount, fetched: allRows.length, malformed: malformedCount,
    pages: pageCount, truncated: hitPageCap, dispatched: newCallIds.length,
  };
}

router.get('/sync', requireAuth, async function(req, res) {
  var userId = req.user.id;
  try {
    var admin = getAdminClient();

    // Look up the connection. 404 if the caller hasn't connected Fathom.
    var connResult = await admin
      .from('fathom_connections')
      .select('access_token, refresh_token, expires_at, last_sync_at, fathom_email, sync_window')
      .eq('user_id', userId)
      .maybeSingle();
    if (connResult.error) {
      console.error('[fathom] sync connection lookup failed for user ' + userId + ': ' + connResult.error.message);
      return res.status(500).json({ error: 'Could not load Fathom connection' });
    }
    if (!connResult.data) {
      return res.status(404).json({ error: 'Not connected to Fathom' });
    }

    var r = await syncUserCalls(admin, userId, connResult.data);
    if (!r.ok) {
      if (r.kind === 'needs_identity') return res.json({ needs_identity: true });
      if (r.kind === 'refresh_failed') return res.status(401).json({ error: r.error });
      if (r.kind === 'fetch_failed')   return res.status(502).json({ error: r.error });
      return res.status(500).json({ error: 'Could not save synced calls' });
    }
    return res.json({
      synced:    r.synced,
      fetched:   r.fetched,
      malformed: r.malformed,
      pages:     r.pages,
      truncated: r.truncated,
    });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[fathom] sync fatal for user ' + userId + ':', err.message);
    res.status(500).json({ error: 'Sync failed' });
  }
});

// ── POST /fathom/sync-all ─────────────────────────────────────────────────────
// Cron-triggered bulk sync (Phase 1.5 — the auto-sync deferred from Phase 1).
// Protected by a shared secret (X-Cron-Secret header must equal CRON_SECRET),
// NOT requireAuth — the cron has no user session. Iterates every connection that
// has a fathom_email set and runs the same per-user sync; per-user failures are
// logged and DO NOT halt the loop. New calls sync in as 'pending' and analyze;
// held ('synced_unanalyzed') calls are never re-inserted, so they stay held.
router.post('/sync-all', async function(req, res) {
  var secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error('[fathom] sync-all called but CRON_SECRET is not set — refusing');
    return res.status(503).json({ error: 'cron not configured' });
  }
  var provided = req.get('X-Cron-Secret') || (req.query && req.query.secret) || '';
  if (provided !== secret) {
    console.warn('[fathom] sync-all unauthorized attempt');
    return res.status(401).json({ error: 'unauthorized' });
  }
  try {
    var admin = getAdminClient();
    var connsResult = await admin
      .from('fathom_connections')
      .select('user_id, access_token, refresh_token, expires_at, last_sync_at, fathom_email, sync_window')
      .not('fathom_email', 'is', null);
    if (connsResult.error) {
      console.error('[fathom] sync-all connection list failed: ' + connsResult.error.message);
      return res.status(500).json({ error: 'Could not load connections' });
    }
    var conns = connsResult.data || [];
    // Skip DEACTIVATED users (User Management, 2026-07-27): a freed seat stops
    // pulling NEW calls. Their existing calls/history are untouched. Absent
    // profile row → active by default (matches the column default).
    var inactive = {};
    if (conns.length) {
      var uids = conns.map(function (c) { return c.user_id; });
      var actQ = await admin.from('user_profiles').select('user_id, active').in('user_id', uids);
      if (!actQ.error) (actQ.data || []).forEach(function (p) { if (p.active === false) inactive[p.user_id] = true; });
    }
    var summary = { total: conns.length, ok: 0, synced_total: 0, dispatched_total: 0, needs_identity: 0, skipped_inactive: 0, errors: 0 };
    for (var i = 0; i < conns.length; i++) {
      var conn = conns[i];
      var uid = conn.user_id;
      if (inactive[uid]) { summary.skipped_inactive += 1; continue; }
      try {
        var r = await syncUserCalls(admin, uid, conn);
        if (r.ok) {
          summary.ok += 1;
          summary.synced_total += r.synced;
          summary.dispatched_total += r.dispatched;
        } else if (r.kind === 'needs_identity') {
          summary.needs_identity += 1;
        } else {
          summary.errors += 1;
          console.error('[fathom] sync-all user ' + uid + ' failed: ' + r.kind + ' ' + (r.error || ''));
        }
      } catch (perUserErr) {
        // A single user's failure must never halt the loop.
        summary.errors += 1;
        console.error('[fathom] sync-all user ' + uid + ' threw: ' + (perUserErr.message || 'unknown'));
      }
    }
    console.log('[fathom] sync-all done: ' + JSON.stringify(summary));

    // Post-sync step: daily manager digests (v1.4 final stage). Fires AFTER
    // every user's sync has completed (the loop above is sequential). Detached
    // fire-and-forget + internally per-manager error-isolated — a digest
    // problem must never fail or block the sync cron (same degrade-gracefully
    // rule as KB). Idempotent across the every-2h cron: the digest cache is
    // keyed per (manager, ET-yesterday, analysis-set+kb hash), so repeat runs
    // in the same day are cache hits with zero Claude spend.
    (async function () {
      var digest = null;
      try {
        var generateDailyDigests = require('../lib/team-digest').generateDailyDigests;
        digest = await generateDailyDigests(admin);
      } catch (digestErr) {
        console.error('[fathom] sync-all digest pass threw (isolated): ' + (digestErr.message || 'unknown'));
      }
      /* ⚠⚠ THE RECOMMENDATIONS WARM-UP (approved 2026-09-01 after measuring:
         26s cold, 1.5-4.4s warm, and it is ONE synthesis now). The first manager
         to open Scout each morning was paying the entire cold cost; everyone
         after paid nothing. This is a warming problem, not a rendering one.
         ⚠ ONE MODEL CALL PER MANAGER PER DAY — the same shape and the same cost
         as the digest already riding this job, and idempotent for the same
         reason: a repeat run in the same day is a cache hit with no spend.
         ⚠⚠ ISOLATED SEPARATELY FROM THE DIGEST, DELIBERATELY. If it shared the
         digest's try, a warm-up failure would be reported as a digest failure —
         and the digest's isolation is exactly what hid two days of missing
         digests. Two passes, two summaries, two failure reports.
         ⚠ It REUSES the digest's manager map and emailMap rather than
         re-deriving them: "who is a manager" has been got wrong nine times and
         must not have a second answer here. If the digest pass failed before
         building them, this is skipped and says so — warming a manager set we
         could not establish is worse than not warming. */
      try {
        if (summary.dispatched_total === 0 && digest && digest.managerMap) {
          var warmTeamRecommendations = require('../lib/team-warm').warmTeamRecommendations;
          await warmTeamRecommendations(admin, { managers: digest.managerMap, emailMap: digest.emailMap || {} });
        } else if (summary.dispatched_total !== 0) {
          /* ⚠ Analyses were dispatched this cycle: they will change the key this
             warm-up would write, so the warm-up moved to the END of the analyze
             loop (routes: the loop calls warmWhenDrained). Warming here was the
             evidenced miss of 2026-09-01. */
          console.log('[team-warm] deferred — ' + summary.dispatched_total + ' analysis(es) dispatched this cycle; the analyze loop warms when the drain finishes');
        } else {
          console.error('[team-warm] SKIPPED — the digest pass did not produce a manager set, '
            + 'so the first manager of the day will pay the full cold cost.');
        }
      } catch (warmErr) {
        console.error('[fathom] sync-all recommendations warm-up threw (isolated): ' + (warmErr.message || 'unknown'));
      }
    })();

    return res.json(summary);
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[fathom] sync-all fatal: ' + err.message);
    res.status(500).json({ error: 'sync-all failed' });
  }
});

// ── POST /fathom/reanalyze ────────────────────────────────────────────────────
// Retry analysis on calls already in the DB but still sitting at
// sync_status='pending' — e.g. rows reset back to 'pending' after a worker bug
// fix (the OAuth transcript fix that left Josh's 200 calls stuck at 'error').
// The /sync route only dispatches analyzeCall for NEWLY-inserted rows, so
// pre-existing pending rows never get picked up; this route is the manual
// re-trigger (and the foundation of the Phase 2 dashboard retry button).
//
// Does NOT call Fathom's /meetings — it re-analyzes what's already stored.
// Returns { queued: N } immediately; analysis runs in the same fire-and-forget
// IIFE pattern as /sync so the caller never waits.
router.post('/reanalyze', requireAuth, async function(req, res) {
  var userId = req.user.id;
  /* ⚠ OWNER-ONLY (2026-09-02). No live control reaches this route — its button
     lives in the archived Fathom strip — but a route is a capability. */
  if (ownerOnlyGrading(req, res)) return;
  try {
    var admin = getAdminClient();

    // Batch size from the request body. Default 10, hard cap 50 — keeps one
    // click to a bounded, quality-checkable sample rather than draining a huge
    // backlog (Josh had 381 pending) into a multi-hour, full-budget run. The
    // detached fire-and-forget loop below isn't durable across dyno restarts,
    // so smaller batches also bound how much is lost if a redeploy interrupts it.
    var body = req.body || {};
    var limit = parseInt(body.limit, 10);
    if (!limit || limit < 1) limit = 10;
    if (limit > 50) limit = 50;

    // Pull this caller's pending calls, most recent first (recent calls are the
    // ones worth reviewing), capped at the batch limit. Scoped to user_id so one
    // closer's retry can never touch another's rows.
    var pendingResult = await admin
      .from('fathom_calls')
      .select('id')
      .eq('user_id', userId)
      .eq('sync_status', 'pending')
      .order('call_date', { ascending: false, nullsFirst: false })
      .limit(limit);
    if (pendingResult.error) {
      console.error('[fathom] reanalyze lookup failed for user ' + userId + ': ' + pendingResult.error.message);
      return res.status(500).json({ error: 'Could not load pending calls' });
    }
    var pendingIds = (pendingResult.data || []).map(function(r) { return r.id; });

    // Fire-and-forget — identical dispatch shape to the /sync IIFE: sequential
    // (Anthropic rate limits + predictable dashboard ordering), lazy-required to
    // dodge the routes/fathom.js ↔ lib/analysis-worker.js circular dependency,
    // per-call errors caught + logged, never propagated. The response below has
    // already been sent by the time these run — closers never wait.
    if (pendingIds.length > 0) {
      (async function() {
        try {
          var analyzeCall = require('../lib/analysis-worker').analyzeCall;
          for (var i = 0; i < pendingIds.length; i++) {
            try {
              await analyzeCall(pendingIds[i], userId);
            } catch (innerErr) {
              console.error('[fathom] reanalyze analyzeCall failed for call ' + pendingIds[i] + ' (user=' + userId + '): ' + (innerErr.message || 'unknown'));
            }
          }
        } catch (outerErr) {
          console.error('[fathom] reanalyze background loop error (user=' + userId + '): ' + (outerErr.message || 'unknown'));
        }
      })();
    }

    console.log('[fathom] Reanalyze queued for user ' + userId + ': queued=' + pendingIds.length + ' (batch_limit=' + limit + ')');
    return res.json({ queued: pendingIds.length, batch_limit: limit });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[fathom] reanalyze fatal for user ' + userId + ':', err.message);
    res.status(500).json({ error: 'Reanalyze failed' });
  }
});

// ── POST /fathom/update-analyses ──────────────────────────────────────────────
// Re-analyze calls that were graded under an OLDER prompt version so they pick up
// the current grader (e.g. Josh's v3 calls → v4 "why this call closed" fields).
// Batch ORDERING only (not sizing): pending block first (explicitly queued work
// outranks staleness), then outdated; BOTH newest-first by fathom_calls.call_date,
// missing dates last within their block. Batch SIZE is set by the caller — the
// first-sync cap (FIRST_SYNC_ANALYZE_CAP) or the re-grade `limit` (default 10) —
// never a fixed 20. Pure — exported for tests.
function orderBatchIds(pendingIds, outdatedIds, dateById) {
  function newestFirst(ids) {
    return ids.slice().sort(function (a, b) {
      var da = dateById[a] || '', db = dateById[b] || '';
      return da < db ? 1 : (da > db ? -1 : 0);
    });
  }
  var seen = {};
  return newestFirst(pendingIds).concat(newestFirst(outdatedIds)).filter(function (id) {
    if (seen[id]) return false; seen[id] = true; return true;
  });
}

// First-sync analysis cap (ruling 2026-07-31, Option B). On a sync, only the
// newest FIRST_SYNC_ANALYZE_CAP newly-synced calls are auto-analyzed; the rest
// sync (sync_status='pending') and stay unanalyzed until the user backfills via
// Update-analyses (7d/30d/all, dry-run + confirm). Rationale: "analyze everything
// on connect" is unbounded — a customer with years of history would auto-fire
// hundreds of Claude analyses, slow + costly, never chosen. Capping gives fast
// time-to-value and loses nothing (the dropdown is the deliberate backfill path).
// MIRROR this cap for Zoom sync when that lands (sub-stage 2).
var FIRST_SYNC_ANALYZE_CAP = require('../lib/sales-constants').FIRST_SYNC_ANALYZE_CAP;

// Pure: given newly-inserted rows [{id, call_date}], return the ids of the newest
// `cap` by call_date (descending; missing/null dates sort last). Exported for tests.
function pickNewestForAnalysis(rows, cap) {
  return (rows || []).slice().sort(function (a, b) {
    var da = (a && a.call_date) || '', db = (b && b.call_date) || '';
    return da < db ? 1 : (da > db ? -1 : 0); // newest first; '' (missing date) sorts last
  }).slice(0, cap).map(function (r) { return r.id; });
}

// Which of this run's NEW calls to auto-analyze. The cap is FIRST-SYNC ONLY:
//   • FIRST sync (last_sync_at is null) = the whole backlog lands on connect —
//     cap to the newest `cap` so a customer with years of history doesn't auto-fire
//     hundreds of Claude analyses; the rest stay pending for the Update-analyses
//     backfill (7d/30d/all dropdown).
//   • STEADY-STATE (last_sync_at set) = only calls recorded since the last sync
//     arrive this run (created_after / from filter) — a naturally-bounded window.
//     Analyze EVERY new one. A per-run cap here would silently leave a busy day's
//     calls past #20 ungraded, which is exactly the failure to avoid.
// Newest-first ordering is preserved either way (predictable dashboard fill). Pure.
function callIdsToAnalyze(newRows, lastSyncAt, cap) {
  var effectiveCap = lastSyncAt ? ((newRows && newRows.length) || 0) : cap;
  return pickNewestForAnalysis(newRows, effectiveCap);
}

// Same shape as /reanalyze, with an explicit reset step: it selects outdated
// 'processed' calls (excluding held/error), flips fathom_calls.sync_status +
// call_analyses.status back to 'pending', then fires the same fire-and-forget
// analyze loop. Kept as its own route (rather than two client round-trips to
// /reanalyze) so the reset + dispatch are atomic and can't race a status poll.
/* ⚠⚠ THE BATCH, WITH THE TARGET PASSED IN. Extracted 2026-08-27 so a manager can
   re-grade a REP's backlog without the self-serve route ever gaining the ability
   to grade someone else.

   ⚠⚠ THE GUARD IT REPLACES WAS NOT REMOVED — IT WAS LEFT INTACT AND ROUTED
   AROUND. `POST /fathom/update-analyses` still passes `req.user.id` and cannot
   do anything else; the cross-user case is a SEPARATE, role-gated route. The
   old shape — point the existing control at a rep — would have made the
   self-serve path capable of grading a stranger, one bad argument away from
   spending someone else's money.

   ⚠ `actorRole` is the SIGNED-IN user's role, never the target's. All-time is
   owner-only, and a manager must not inherit an owner rep's allowance. */
/* ⚠⚠ EVERY GRADING ACT IS OWNER-ONLY (Justin, 2026-09-02): "no I DON'T want
   closers or anyone but admins be able to touch reanalyze." This overrules the
   block before, which had kept a rep's own grading as a different act — it is
   not a different act to him. Self-serve, cross-user, reanalyze, every window:
   one gate, called first at every route, before any lookup (pricing a run you
   may not start is not a loophole worth leaving). Server-side, because a
   hidden button is a suggestion and this one spends money.
   ⚠ FAIL CLOSED: requireAuth fails OPEN on a DB blip and leaves the role
   undefined — undefined is not 'owner', so a missing role refuses exactly as a
   wrong one does. The refusal names who can, so the client says the same. */
function ownerOnlyGrading(req, res) {
  if (req.userProfileRole === 'owner') return false;
  console.warn('[fathom] grading refused: actor=%s role=%s path=%s', req.user && req.user.id, req.userProfileRole, req.path);
  res.status(403).json({ error: 'Grading is limited to admins.' });
  return true;
}
async function runUpdateAnalyses(req, res, userId) {

  /* ⚠ The all-time cap that lived here (owner-only, 2026-08-25) is now
     enforced by ownerOnlyGrading at EVERY route that reaches this runner —
     since 2026-09-02 no non-owner can call it with any scope, so a role check
     inside it could never fire. A dead check is a promise the code does not
     keep; it was removed, not left as decoration. */
  try {
    var admin = getAdminClient();
    var worker = require('../lib/analysis-worker');
    var currentVersion = worker.ANALYSIS_PROMPT_VERSION;

    var body = req.body || {};
    var limit = parseInt(body.limit, 10);
    if (!limit || limit < 1) limit = 10;
    if (limit > 50) limit = 50;

    var outdatedIds;
    try {
      outdatedIds = await outdatedCallIds(admin, userId, currentVersion);
    } catch (lookupErr) {
      console.error('[fathom] update-analyses lookup failed for user ' + userId + ': ' + lookupErr.message);
      return res.status(500).json({ error: 'Could not load outdated calls' });
    }
    // One batch covers BOTH stale-version analyses and calls already sitting at
    // sync_status='pending' (manually reset / recovered rows) — pending rows are
    // status!='done' so outdatedCallIds can't see them, and without this union a
    // reset call would need a separate /reanalyze click. Pending first (they
    // were explicitly queued), then outdated; sets are disjoint by construction
    // (pending analyses are never status='done') but dedupe anyway.
    var pendingQ = await admin
      .from('fathom_calls')
      .select('id')
      .eq('user_id', userId)
      .eq('sync_status', 'pending')
      .order('call_date', { ascending: false, nullsFirst: false });
    var pendingIds2 = pendingQ.error ? [] : (pendingQ.data || []).map(function (r) { return r.id; });
    if (pendingQ.error) console.error('[fathom] update-analyses pending lookup failed (proceeding with outdated only): ' + pendingQ.error.message);

    /* ⚠⚠ FAILED CALLS ARE NOW REACHABLE. Before this the batch was
       pending ∪ outdated, and an errored row is in NEITHER — so no button
       anywhere could retry one, and last night's 153 only cleared because they
       were flipped in SQL by hand. ⚠ Only the RETRYABLE ones: a call whose
       transcript does not exist would otherwise be re-dispatched forever and
       keep the failed count permanently non-zero. */
    var failedIds = [];
    try {
      var fq = await admin.from('fathom_calls').select('id, call_date')
        .eq('user_id', userId).eq('sync_status', 'error')
        .not('not_a_sales_call', 'is', true).is('duplicate_of', null);
      var failedRows = fq.error ? [] : (fq.data || []);
      for (var fi = 0; fi < failedRows.length; fi += CHUNK) {
        var slice = failedRows.slice(fi, fi + CHUNK);
        var fa = await admin.from('call_analyses').select('fathom_call_id, overall_summary')
          .in('fathom_call_id', slice.map(function (x) { return x.id; })).eq('status', 'error');
        var reasonBy = {};
        if (!fa.error) (fa.data || []).forEach(function (a) { reasonBy[a.fathom_call_id] = a.overall_summary; });
        slice.forEach(function (row) {
          if (classifyFailure(reasonBy[row.id], row.call_date) !== 'permanent') failedIds.push(row.id);
        });
      }
    } catch (fErr) {
      console.error('[fathom] update-analyses failed-call lookup failed (proceeding without them): ' + (fErr.message || 'unknown'));
    }
    // Newest-first by CALL date across both blocks (outdatedCallIds orders by
    // analyzed_at, which is analysis recency, not call recency) — fetch the
    // call dates for the union and let orderBatchIds do the rest.
    var dateById = {};
    var allIds = pendingIds2.concat(failedIds).concat(outdatedIds);
    for (var ci = 0; ci < allIds.length; ci += CHUNK) {
      var dq = await admin.from('fathom_calls').select('id, call_date').in('id', allIds.slice(ci, ci + CHUNK));
      if (dq.error) { console.error('[fathom] update-analyses date lookup failed (order degrades to analyzed_at): ' + dq.error.message); break; }
      (dq.data || []).forEach(function (r) { dateById[r.id] = r.call_date || ''; });
    }
    /* Failed rows ride with the pending block — both are "explicitly queued
       work" and outrank staleness, and orderBatchIds keeps each block
       newest-first. */
    var unionIds = orderBatchIds(pendingIds2.concat(failedIds), outdatedIds, dateById);

    // How-far-back scope (2026-07-27): '7d' | '30d' | 'all' re-grades EVERY
    // outdated/pending call in that window (not just the newest 20). Backward-
    // compatible: without `scope`, the old newest-`limit` batch behaviour holds.
    // dry_run returns the count only, so the UI can confirm before triggering
    // (all-time on 250+ calls = 250+ Claude calls).
    var scope = (typeof body.scope === 'string') ? body.scope : null;
    var ids;
    if (scope) {
      var days = scope === 'all' ? null : (scope === '7d' ? 7 : scope === '30d' ? 30 : NaN);
      if (Number.isNaN(days)) return res.status(400).json({ error: "scope must be '7d', '30d', or 'all'" });
      if (days == null) { ids = unionIds; }
      else {
        var cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        ids = unionIds.filter(function (id) { return (dateById[id] || '') >= cutoff; });
      }
    } else {
      ids = unionIds.slice(0, limit);
    }

    if (body.dry_run) {
      return res.json({ count: ids.length, scope: scope || null, outdated: outdatedIds.length,
                        pending: pendingIds2.length, failed: failedIds.length });
    }

    /* ⚠⚠⚠ NEVER RESET A CALL THAT A RUN IS CURRENTLY WORKING ON — THE CLAIM IS
       THE SAFETY MECHANISM AND THIS RESET USED TO DESTROY IT.

       `claimAnalysisRun` refuses a duplicate only while the row reads
       status='processing' with a FRESH `analyzed_at`. The reset below writes
       'pending' over every id with no status guard, so a second press wiped that
       claim and a second loop could grade a call the first loop was mid-way
       through. Two full analyses, one call, and the rep pays for both.

       ⚠ CORRECTING MY OWN EARLIER REPORT: rows the first run has FINISHED are
       NOT re-selected — analyzeCall sets sync_status='processed' and stamps the
       current prompt_version, which removes them from both the pending and the
       outdated lists. The exposure is IN-FLIGHT and NOT-YET-STARTED rows.

       ⚠ Fresh claims are excluded from the reset AND from the dispatch list:
       resetting them is the corruption, and dispatching them is the double
       spend. A stale claim (older than CLAIM_STALE_MS) is a dead run and is
       deliberately still reclaimable — that is what lets a killed drain heal. */
    var heldIds = [];
    if (ids.length > 0) {
      var claimCutoff = new Date(Date.now() - worker._CLAIM_STALE_MS).toISOString();
      for (var hi = 0; hi < ids.length; hi += CHUNK) {
        var held = await admin.from('call_analyses')
          .select('fathom_call_id')
          .in('fathom_call_id', ids.slice(hi, hi + CHUNK))
          .eq('status', 'processing')
          .gt('analyzed_at', claimCutoff);
        if (held.error) {
          /* ⚠ FAIL CLOSED. If we cannot tell which calls are being worked on we
             must not reset anything — a wrong reset spends money twice, and
             doing nothing costs only a retry. */
          console.error('[fathom] update-analyses could not read in-flight claims for user ' + userId
            + ' — refusing to reset: ' + held.error.message);
          return res.status(503).json({ error: 'Grading is busy right now. Try again in a moment.' });
        }
        (held.data || []).forEach(function (r) { heldIds.push(r.fathom_call_id); });
      }
      if (heldIds.length) {
        var heldSet = {};
        heldIds.forEach(function (x) { heldSet[x] = true; });
        ids = ids.filter(function (x) { return !heldSet[x]; });
        console.log('[fathom] update-analyses skipped ' + heldIds.length
          + ' call(s) already being graded by a live run (user ' + userId + ')');
      }
    }

    if (ids.length > 0) {
      // Reset step: back to 'pending' on both tables so the worker re-grades them
      // (and so the reanalyze/pending UI reflects them if the page reloads mid-run).
      var fcReset = await admin.from('fathom_calls').update({ sync_status: 'pending' }).in('id', ids);
      if (fcReset.error) {
        console.error('[fathom] update-analyses fathom_calls reset failed for user ' + userId + ': ' + fcReset.error.message);
        return res.status(500).json({ error: 'Could not reset calls' });
      }
      /* ⚠ A HUMAN PRESSING RETRY GETS A FULL BUDGET. The attempt counters bound
         AUTOMATIC retries; a person choosing to run this is a different act, and
         leaving a spent counter would make their click a no-op that fails again
         immediately with "giving up". */
      var caReset = await admin.from('call_analyses')
        .update({ status: 'pending', transcript_attempts: 0, model_attempts: 0 })
        .in('fathom_call_id', ids);
      if (caReset.error) {
        // Non-fatal: fathom_calls is already pending; the worker re-upserts the
        // analysis row anyway. Log and proceed.
        console.error('[fathom] update-analyses call_analyses reset failed for user ' + userId + ': ' + caReset.error.message);
      }

      // Fire-and-forget analyze — identical dispatch shape to /sync and /reanalyze.
      (async function() {
        try {
          var analyzeCall = worker.analyzeCall;
          for (var i = 0; i < ids.length; i++) {
            try {
              await analyzeCall(ids[i], userId);
            } catch (innerErr) {
              console.error('[fathom] update-analyses analyzeCall failed for call ' + ids[i] + ' (user=' + userId + '): ' + (innerErr.message || 'unknown'));
            }
          }
        } catch (outerErr) {
          console.error('[fathom] update-analyses background loop error (user=' + userId + '): ' + (outerErr.message || 'unknown'));
        }
      })();
    }

    console.log('[fathom] Update-analyses queued for user ' + userId + ': queued=' + ids.length + ' remaining=' + (unionIds.length - ids.length) + ' (outdated=' + outdatedIds.length + ', pending=' + pendingIds2.length + ', in_flight_skipped=' + heldIds.length + ', batch_limit=' + limit + ')');
    return res.json({ queued: ids.length, remaining: unionIds.length - ids.length,
                      already_running: heldIds.length, batch_limit: limit });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[fathom] update-analyses fatal for user ' + userId + ':', err.message);
    res.status(500).json({ error: 'Update analyses failed' });
  }
}

// Self-serve: grades YOUR OWN calls. Unchanged — it has never been able to
// name another user and still cannot.
router.post('/update-analyses', requireAuth, async function(req, res) {
  /* ⚠ OWNER-ONLY since 2026-09-02 — a rep no longer grades their own calls. */
  if (ownerOnlyGrading(req, res)) return;
  return runUpdateAnalyses(req, res, req.user.id);
});

/* ── POST /fathom/update-analyses/:user_id ───────────────────────────────────
 * A manager or owner re-grades a REP's backlog. Justin's ruling — it is the
 * proper fix for handing a customer a list of steps to run it themselves.
 *
 * ⚠⚠ WHAT IT GRADES, STATED PLAINLY: the calls belonging to `:user_id`, never
 * the caller's. That single fact is the whole feature, and it is why this is a
 * separate route rather than a parameter on the self-serve one — that route
 * still passes `req.user.id` and is structurally incapable of naming anyone else.
 *
 * ⚠⚠ THE BOUNDARY, DECIDED AND ENFORCED: a manager may only grade a rep ON
 * THEIR OWN TEAM (`managed_by === self`); an owner may grade anyone. This is the
 * SAME predicate every other cross-user route in this codebase uses, and it is
 * checked SERVER-SIDE — a hidden button is a suggestion, and this one spends
 * money. A plain user is refused outright: a rep must not grade a peer.
 *
 * ⚠ ALL-TIME REMAINS OWNER-ONLY and reuses the EXISTING check inside
 * runUpdateAnalyses — `actorRole` is the SIGNED-IN user's role, so a manager
 * cannot inherit an owner rep's allowance by pointing at them. No second cap is
 * introduced: two caps that disagree is the same defect class as two panels
 * answering about different populations.
 */
router.post('/update-analyses/:user_id', requireAuth, async function(req, res) {
  var target = req.params.user_id;
  var role = req.userProfileRole;

  /* ⚠⚠ ADMIN-ONLY (Justin's ruling, 2026-09-02). This NARROWS the 2026-08-28
     ruling above — managers and above could grade a rep on their own team —
     to OWNERS ONLY. WHO changes; WHAT does not (30 days, the same runner, the
     same claim). The self-serve route is untouched: a rep grading their own
     calls is a different act, and it is how Godwin's backlog was actually
     cleared.
     THE REASON, so it is not softened later: re-analysing spends money on
     someone else's account, and once onboarding exists a manager with a
     re-analyse button and a growing team is an unbounded spend path. Today
     there are nine users and one person pressing it.
     ⚠ The team-boundary lookup that gated managers is GONE, not left dead: an
     owner grades anyone, so a check that could never run would be a promise
     the code does not keep. Enforced here, not only in the UI — a hidden
     button is a suggestion, and this one spends money. The refusal names who
     can, so the client can say the same thing.
     ⚠ FAIL CLOSED. requireAuth fails OPEN on a DB error, leaving the role
     undefined — which is not 'owner', so a blip refuses rather than grants. */
  if (ownerOnlyGrading(req, res)) return;
  void role;
  return runUpdateAnalyses(req, res, target);
});

// ── GET /fathom/identity-options ──────────────────────────────────────────────
// Feeds the dashboard's "which email do you use for Fathom?" prompt. Returns the
// currently-stored fathom_email (or null) plus a suggestion list.
//
// The suggestions come from Fathom itself: we fetch ONE unfiltered page of
// meetings and tally the distinct recorded_by emails (with counts, most frequent
// first) so the user PICKS their real recorder identity instead of guessing.
// This is important because Fathom's recorded_by is often a workspace-assigned
// email that differs from the user's login/Scout email (e.g. joshua.mock@8fig.co
// vs josh@scoutsystems.io) — a guessed login email filters to zero calls. Falls
// back to the Scout login email if the fetch fails or the user isn't connected.
router.get('/identity-options', requireAuth, async function(req, res) {
  var userId = req.user.id;
  try {
    var admin = getAdminClient();
    var connResult = await admin
      .from('fathom_connections')
      .select('access_token, refresh_token, expires_at, fathom_email')
      .eq('user_id', userId)
      .maybeSingle();
    if (connResult.error) {
      console.error('[fathom] identity-options lookup failed for user ' + userId + ': ' + connResult.error.message);
      return res.status(500).json({ error: 'Could not load Fathom identity' });
    }
    var conn = connResult.data;
    var current = (conn && conn.fathom_email) || null;

    // Last-resort fallback: the Scout login email (may differ from Fathom's —
    // that's exactly why the picked-from-data suggestions below are preferred).
    var scoutFallback = req.user.email
      ? [{ email: req.user.email, name: null, count: null }]
      : [];

    // Not connected / no token — can't ask Fathom who recorded. Fall back.
    if (!conn || !conn.access_token) {
      return res.json({ current: current, suggestions: scoutFallback });
    }

    var suggestions;
    try {
      var accessToken = await getValidAccessToken(admin, userId, conn);
      var page = await fetchMeetingsPage(accessToken, null, null, false, false);
      var items = Array.isArray(page.items) ? page.items : [];
      var byEmail = {};
      for (var i = 0; i < items.length; i++) {
        var rb = items[i] && items[i].recorded_by;
        if (!rb || typeof rb.email !== 'string' || !rb.email) continue;
        if (!byEmail[rb.email]) {
          byEmail[rb.email] = { email: rb.email, name: (typeof rb.name === 'string' ? rb.name : null), count: 0 };
        }
        byEmail[rb.email].count += 1;
      }
      /* ⚠⚠ RANK BY WHO IS CONNECTING, NOT BY WHO HAS BEEN BUSIEST.
         The old order was `count DESC` — how often each person appears in ONE
         unfiltered page of the last ten WORKSPACE meetings. That is a fact
         about recent activity with NO relationship to the person choosing.
         On 2026-08-31 it offered Dre first (7 of the last 10) and Nathan's own
         address third; the top of the list was picked and 41 of Dre's calls
         were ingested into his account. Nobody should be blamed for picking
         the top of a list sorted by the wrong thing.
         ⚠ An EXACT match on the signed-in address is not a suggestion, it is
         the answer — it is pinned first and the UI selects it by default.
         ⚠ Ordering only. Nothing here auto-commits, and no fuzzy rule is used
         to RESOLVE an identity: a near miss is still just a list position. */
      var meNorm = String(req.user.email || '').trim().toLowerCase();
      var meLocal = meNorm.split('@')[0];
      function affinity(e) {
        var n = String(e || '').trim().toLowerCase();
        if (meNorm && n === meNorm) return 3;                       // exact — the answer
        if (meLocal && n.split('@')[0] === meLocal) return 2;       // same local part
        if (meLocal && meLocal.length > 2 && n.indexOf(meLocal) === 0) return 1;
        return 0;
      }
      suggestions = Object.keys(byEmail).map(function(k) { return byEmail[k]; })
        .map(function(x) { x.affinity = affinity(x.email); return x; })
        .sort(function(a, b) {
          if (b.affinity !== a.affinity) return b.affinity - a.affinity;
          return b.count - a.count;
        })
        .slice(0, 8);
      if (suggestions.length === 0) suggestions = scoutFallback;
    } catch (fetchErr) {
      // Best-effort: a Fathom hiccup shouldn't break the prompt.
      console.error('[fathom] identity-options meeting fetch failed for user ' + userId + ': ' + (fetchErr.message || 'unknown'));
      suggestions = scoutFallback;
    }

    return res.json({ current: current, suggestions: suggestions });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[fathom] identity-options fatal for user ' + userId + ':', err.message);
    res.status(500).json({ error: 'Could not load Fathom identity' });
  }
});

// ── POST /fathom/identity ─────────────────────────────────────────────────────
// Stores the connected user's Fathom email (from the dashboard prompt) so sync
// can apply the recorded_by[] filter. Plausible-email validation only — the real
// confirmation is whether a filtered sync returns the user's own calls. UPDATE
// (not upsert): a connection row must already exist to be setting identity.
router.post('/identity', requireAuth, async function(req, res) {
  var userId = req.user.id;
  try {
    var body = req.body || {};
    var email = (typeof body.email === 'string') ? body.email.trim() : '';
    if (!email || email.length > 254 || /\s/.test(email) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    var admin = getAdminClient();
    var update = await admin
      .from('fathom_connections')
      .update({ fathom_email: email, updated_at: new Date().toISOString() })
      .eq('user_id', userId);
    if (update.error) {
      console.error('[fathom] identity save failed for user ' + userId + ': ' + update.error.message);
      return res.status(500).json({ error: 'Could not save Fathom email' });
    }
    console.log('[fathom] identity set for user ' + userId);
    return res.json({ ok: true });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[fathom] identity save fatal for user ' + userId + ':', err.message);
    res.status(500).json({ error: 'Could not save Fathom email' });
  }
});

// ── GET /fathom/status ───────────────────────────────────────────────────────
// Dashboard polls this on load to decide which Fathom strip to show.
// Returns connection metadata (with tokens redacted — never leak) plus the
// total call count synced for this user. Two parallel queries since there's
// no FK between fathom_calls and fathom_connections.
// Every DONE analysis for this user graded on a version OTHER than the current
// one (NULL prompt_version counts as outdated). Returned most-recent-analyzed
// first as fathom_calls UUIDs (call_analyses.fathom_call_id === fathom_calls.id).
//
// Definition change (was: join fathom_calls.sync_status='processed'): the count
// is now based PURELY on call_analyses.status='done'. Held calls carry
// status='synced_unanalyzed', so they're excluded naturally — no sync_status join
// is needed to protect the holdback. The old 'processed' join UNDER-counted: a
// call reset to fathom_calls.sync_status='pending' (or left 'error') by a prior
// "Update analyses" whose re-analysis was interrupted (deploy-race) still had a
// done+old analysis row, but escaped the 'processed' filter. Now N == exactly
// "all done analyses where prompt_version != CURRENT". Paginated to dodge the
// supabase-js 1000-row cap.
/* ⚠ MOVED to lib/grading-backlog.js — it answers a backlog question, not a
   route question, and a second caller (GET /me/grading-backlog) now needs it.
   Imported at the top of this file; the name and behaviour are unchanged. */

// ── POST /fathom/sync-window ────────────────────────────────────────────────
// Store how far back the user wants their history pulled: 30d | 90d | all.
router.post('/sync-window', requireAuth, async function (req, res) {
  var win = syncWindow.sanitizeWindow(req.body && req.body.window);
  if (win === undefined) {
    return res.status(400).json({ error: 'window must be one of: ' + syncWindow.WINDOWS.join(', ') });
  }
  try {
    var admin = getAdminClient();
    var upd = await admin.from('fathom_connections')
      .update({ sync_window: win, updated_at: new Date().toISOString() })
      .eq('user_id', req.user.id).select('user_id, sync_window');
    if (upd.error) throw new Error(upd.error.message);
    if (!upd.data || !upd.data.length) return res.status(404).json({ error: 'Not connected to Fathom.' });
    res.json({ ok: true, window: win, cost: syncWindow.windowCost(win) });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[fathom] sync-window error:', err.message);
    res.status(500).json({ error: 'Could not save that choice' });
  }
});

// ── POST /fathom/sync-history ───────────────────────────────────────────────
// Pull the OLDER tail. A normal sync passes created_after=last_sync_at and can
// only ever fetch NEWER calls, so once the first sync has stamped, history is
// unreachable — this is the way back, and it exists so an ALREADY-CONNECTED
// user (Josh) does not have to disconnect and reconnect to widen their window.
router.post('/sync-history', requireAuth, async function (req, res) {
  try {
    var admin = getAdminClient();
    var entitlement = await admin.from('backdate_entitlements').select('user_id').eq('user_id', req.user.id).maybeSingle();
    if (entitlement.error) throw new Error('backdate entitlement lookup failed: ' + entitlement.error.message);
    if (!entitlement.data) return res.status(403).json({ error: 'Historical sync is available only with the 30-day backdate add-on.' });
    var win = syncWindow.sanitizeWindow(req.body && req.body.window);
    if (win && win !== '30d') return res.status(400).json({ error: 'The purchased backdate covers the last 30 days only.' });
    if (win === '30d') {
      await admin.from('fathom_connections')
        .update({ sync_window: win, updated_at: new Date().toISOString() })
        .eq('user_id', req.user.id);
    }
    var c = await admin.from('fathom_connections')
      .select('user_id, access_token, refresh_token, expires_at, last_sync_at, fathom_email, sync_window')
      .eq('user_id', req.user.id).maybeSingle();
    if (c.error) throw new Error(c.error.message);
    if (!c.data) return res.status(404).json({ error: 'Not connected to Fathom.' });

    var r = await syncUserCalls(admin, req.user.id, c.data, { history: true });
    if (!r.ok && r.kind === 'needs_identity') return res.json({ needs_identity: true });
    if (!r.ok) return res.status(502).json({ error: r.error || 'History sync failed' });
    res.json({ ok: true, synced: r.synced, fetched: r.fetched, pages: r.pages, truncated: r.truncated, window: c.data.sync_window || null });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[fathom] sync-history error:', err.message);
    res.status(500).json({ error: 'History sync failed' });
  }
});

router.get('/status', requireAuth, async function(req, res) {
  var userId = req.user.id;
  try {
    var admin = getAdminClient();

    var connPromise = admin
      .from('fathom_connections')
      .select('connected_at, last_sync_at, last_sync_status, last_sync_error, scope, expires_at, fathom_email, sync_window')
      .eq('user_id', userId)
      .maybeSingle();
    var countPromise = admin
      .from('fathom_calls')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .not('not_a_sales_call', 'is', true)
      .is('duplicate_of', null);
    // Pending-call count drives the dashboard's "Reanalyze" button visibility —
    // the button only shows when there are calls sitting at sync_status='pending'
    // waiting for the analysis worker (e.g. rows reset after the transcript fix).
    var pendingCountPromise = admin
      .from('fathom_calls')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .not('not_a_sales_call', 'is', true)
      .is('duplicate_of', null)
      .eq('sync_status', 'pending');

    var connResult = await connPromise;
    var countResult = await countPromise;
    var pendingCountResult = await pendingCountPromise;

    // Outdated-analyses count — drives the "Update analyses (N outdated)" button
    // that appears when there's nothing pending but calls were graded under an
    // older prompt version. Non-fatal: on error, report 0 (button stays hidden).
    var currentVersion = require('../lib/analysis-worker').ANALYSIS_PROMPT_VERSION;
    var outdatedCount = 0;
    try {
      outdatedCount = (await outdatedCallIds(admin, userId, currentVersion)).length;
    } catch (outdatedErr) {
      console.error('[fathom] status outdated-count failed for user ' + userId + ': ' + outdatedErr.message);
    }

    if (connResult.error) {
      console.error('[fathom] status connection lookup failed for user ' + userId + ': ' + connResult.error.message);
      return res.status(500).json({ error: 'Could not load Fathom status' });
    }
    if (countResult.error) {
      // Non-fatal: render with 0 calls. The strip will still show connection state.
      console.error('[fathom] status count lookup failed for user ' + userId + ': ' + countResult.error.message);
    }
    if (pendingCountResult.error) {
      // Non-fatal: render with 0 pending (Reanalyze button stays hidden).
      console.error('[fathom] status pending-count lookup failed for user ' + userId + ': ' + pendingCountResult.error.message);
    }

    if (!connResult.data) {
      return res.json({ connected: false });
    }
    var c = connResult.data;
    return res.json({
      connected:        true,
      fathom_email:     c.fathom_email || null,
      sync_window:      c.sync_window || null,   // 30d|90d|all; null = never chosen
      connected_at:     c.connected_at,
      last_sync_at:     c.last_sync_at,
      last_sync_status: c.last_sync_status,
      last_sync_error:  c.last_sync_error,
      scope:            c.scope,
      expires_at:       c.expires_at,
      call_count:       (typeof countResult.count === 'number') ? countResult.count : 0,
      pending_count:    (typeof pendingCountResult.count === 'number') ? pendingCountResult.count : 0,
      outdated_count:   outdatedCount,
      prompt_version:   currentVersion,
    });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[fathom] status fatal for user ' + userId + ':', err.message);
    res.status(500).json({ error: 'Status failed' });
  }
});

// ── GET /fathom/calls ────────────────────────────────────────────────────────
// Powers the v1.3.0 Call Library page on the dashboard. Returns the caller's
// fathom_calls page joined with the corresponding call_analyses row (when one
// exists) so each card can show its analysis state + score in one round trip.
//
// Pagination: limit (1..100, default 20) + offset (>=0, default 0). This
// diverges from /me/sessions's `?before=` cursor pattern by design — the
// brief for the Call Library specified limit/offset, and call counts per
// user are bounded enough that offset performance isn't a concern at this
// scale. Cursor can be added in a follow-up if user counts grow.
//
// The join is two queries + JS merge to match the established
// computeCountsBySession-style pattern in /me/sessions (supabase-js v2 has
// no Postgres JOIN syntax; embed-via-FK was considered but adds extra
// complexity for a one-to-zero-or-one relationship like this one).
// Parse the shared /calls query options (used by /fathom/calls and the admin
// mirror). filter=analyzed|objections restricts to calls with a done analysis /
// with ≥1 objection highlight (powers the donut drill-downs). sort=score orders
// worst-first. from/to window on call_date so a drill matches its donut's count.
function parseCallListOpts(req) {
  var limit = parseInt(req.query.limit, 10);
  if (!limit || limit < 1) limit = 20;
  if (limit > 100) limit = 100;
  var offset = parseInt(req.query.offset, 10);
  if (!offset || offset < 0) offset = 0;
  // (q) 2026-08-17 — closed / not_closed use the EXISTING outcome. A call is
  // closed iff call_analyses.outcome = 'closed'; no second predicate is invented.
  var FILTERS = ['analyzed', 'objections', 'closed', 'not_closed'];
  var filter = (FILTERS.indexOf(req.query.filter) !== -1) ? req.query.filter : null;
  var sort = (req.query.sort === 'score') ? 'score' : null;
  var from = (req.query.from && !isNaN(Date.parse(req.query.from))) ? req.query.from : null;
  var to = (req.query.to && !isNaN(Date.parse(req.query.to))) ? req.query.to : null;
  return { limit: limit, offset: offset, filter: filter, sort: sort, from: from, to: to };
}

// Distinct fathom_call ids for a user from a child table, optionally refined.
// Paginated so the 1000-row cap can't truncate. Returns a plain-object id set.
async function distinctChildCallIds(admin, table, userId, refine) {
  var ids = {};
  var PAGE = 1000, start = 0;
  while (true) {
    var qb = admin.from(table).select('fathom_call_id').eq('user_id', userId).range(start, start + PAGE - 1);
    if (refine) qb = refine(qb);
    var r = await qb;
    if (r.error) throw new Error(table + ': ' + r.error.message);
    var batch = r.data || [];
    for (var i = 0; i < batch.length; i++) ids[batch[i].fathom_call_id] = true;
    if (batch.length < PAGE) break;
    start += PAGE;
  }
  return ids;
}

// Shared call-list loader (self + admin pivot). Returns { calls, limit, offset }.
async function loadCallsList(admin, userId, opts) {
  var restrict = null;
  if (opts.filter === 'objections') {
    restrict = await distinctChildCallIds(admin, 'call_highlights', userId, function(q) { return q.eq('type', 'objection'); });
  } else if (opts.filter === 'analyzed') {
    restrict = await distinctChildCallIds(admin, 'call_analyses', userId, function(q) { return q.eq('status', 'done'); });
  } else if (opts.filter === 'closed') {
    restrict = await distinctChildCallIds(admin, 'call_analyses', userId, function(q) {
      return q.eq('status', 'done').eq('outcome', 'closed');
    });
  } else if (opts.filter === 'not_closed') {
    // ⚠ NOT CLOSED MEANS "GRADED, AND THE OUTCOME IS NOT closed" — it does NOT
    // sweep in calls that have no analysis yet. Measured on live data, 46% of
    // calls have no outcome at all; folding those into "not closed" would assert
    // a result for a call nobody has graded. They are excluded from BOTH sides,
    // and the view says how many that is rather than hiding it.
    restrict = await distinctChildCallIds(admin, 'call_analyses', userId, function(q) {
      return q.eq('status', 'done').not('outcome', 'is', null).neq('outcome', 'closed');
    });
  }
  if (restrict && Object.keys(restrict).length === 0) {
    return { calls: [], limit: opts.limit, offset: opts.offset };
  }

  // When restricting or sorting-by-score we need the candidate set in memory
  // (bounded per user) to filter/sort then paginate in JS; otherwise page in DB.
  var needFullSet = !!restrict || opts.sort === 'score';
  var q = admin
    .from('fathom_calls')
    /* ⚠⚠ not_a_sales_call IS SELECTED AND DELIBERATELY NOT FILTERED. This is the
       CALL LIBRARY: a marked call must STAY VISIBLE, flagged, because if it
       vanishes it cannot be re-opened and therefore cannot be UN-marked -- data
       loss wearing a filter's clothes.
       ⚠ SELECTED *AND* USED. Selecting a column and forgetting to use it, and
       using one you forgot to select, are the same bug from opposite ends; this
       codebase has shipped the second four times. The flag is emitted in the
       mapped payload below and asserted in test/not-a-sales-call.test.js. */
    .select('id, fathom_call_id, title, call_date, duration_seconds, recording_url, sync_status, not_a_sales_call, duplicate_of, exclusion_reason, call_kind, call_kind_source')
    .eq('user_id', userId)
    .order('call_date', { ascending: false, nullsFirst: false });
  if (opts.from) q = q.gte('call_date', opts.from);
  if (opts.to)   q = q.lte('call_date', opts.to);
  q = needFullSet ? q.range(0, 9999) : q.range(opts.offset, opts.offset + opts.limit - 1);
  var callsResult = await q;
  if (callsResult.error) throw new Error('fathom_calls: ' + callsResult.error.message);
  var calls = callsResult.data || [];
  if (restrict) calls = calls.filter(function(c) { return restrict[c.id]; });
  if (calls.length === 0) return { calls: [], limit: opts.limit, offset: opts.offset };

  // Enrich with analyses (chunked .in — cap-safe).
  var ids = calls.map(function(c) { return c.id; });
  var analysisByCallId = {};
  for (var c = 0; c < ids.length; c += CHUNK) {
    var ar = await admin
      .from('call_analyses')
      .select('fathom_call_id, status, overall_score, overall_summary, outcome, outcome_source, prospect_name')
      .in('fathom_call_id', ids.slice(c, c + CHUNK));
    if (!ar.error) (ar.data || []).forEach(function(a) { analysisByCallId[a.fathom_call_id] = a; });
  }
  var enriched = calls.map(function(cc) {
    var a = analysisByCallId[cc.id] || null;
    return {
      id: cc.id, fathom_call_id: cc.fathom_call_id, title: cc.title, call_date: cc.call_date,
      duration_seconds: cc.duration_seconds, recording_url: cc.recording_url, sync_status: cc.sync_status,
      // ⚠ THE FLAG. Selected above and USED here — a marked call renders flagged
      // in the library rather than disappearing from it.
      not_a_sales_call: cc.not_a_sales_call === true,
      /* ⚠ SHOWN, NOT HIDDEN — the same treatment not_a_sales_call gets. The
         library is a RECORD; the counts are the aggregate. Hiding a suppressed
         duplicate would be data loss wearing a filter's clothes, and a user who
         knows both providers recorded a call would find one of them missing
         with no explanation. */
      is_duplicate: !!cc.duplicate_of,
      analysis_status: a ? a.status : null, overall_score: a ? a.overall_score : null, overall_summary: a ? a.overall_summary : null,
      outcome: a ? a.outcome : null, outcome_source: a ? a.outcome_source : null,
      /* H710: the two list controls — inline rename on the NAME and the call-type TAG — need these on the row */
      prospect_name: a ? (a.prospect_name || null) : null,
      call_kind: cc.call_kind || null,
    };
  });

  if (opts.sort === 'score') {
    enriched.sort(function(x, y) {
      var xs = (typeof x.overall_score === 'number') ? x.overall_score : Infinity; // nulls last
      var ys = (typeof y.overall_score === 'number') ? y.overall_score : Infinity;
      return xs - ys; // worst-first
    });
  }
  if (needFullSet) enriched = enriched.slice(opts.offset, opts.offset + opts.limit);
  return {
    calls: enriched, limit: opts.limit, offset: opts.offset,
    // (q) Counts across the WHOLE WINDOW, not this page — the control labels are
    // about the range the user picked, and a per-page count would change as they
    // paged through. `ungraded` is surfaced deliberately: it is the set that
    // belongs to NEITHER side, and on live data it is ~46% of calls.
    outcome_counts: await windowOutcomeCounts(admin, userId, opts),
  };
}

// Closed / not-closed / ungraded over the date window. One id sweep + one
// analyses sweep, mirroring the enrichment above rather than inventing a
// different way to ask the same question.
async function windowOutcomeCounts(admin, userId, opts) {
  /* ⚠ call_date comes along because the FAILED split needs it: a Zoom transcript
     that is merely late is retryable and one past the window is not, and
     lib/zoom-retry.js decides that on AGE. */
  var ids = [], dateById = {}, PAGE = 1000, start = 0;
  for (;;) {
    var q = admin.from('fathom_calls').select('id, call_date').eq('user_id', userId)
    .not('not_a_sales_call', 'is', true)
    .is('duplicate_of', null);
    if (opts.from) q = q.gte('call_date', opts.from);
    if (opts.to) q = q.lte('call_date', opts.to);
    var r = await q.range(start, start + PAGE - 1);
    if (r.error) return { closed: null, not_closed: null, ungraded: null, total: null };
    var b = r.data || [];
    b.forEach(function (x) { ids.push(x.id); dateById[x.id] = x.call_date || null; });
    if (b.length < PAGE) break;
    start += PAGE;
  }
  var closed = 0, notClosed = 0, graded = 0;
  /* ⚠⚠ FAILED CALLS WERE ABSENT FROM THIS ENTIRELY. They are not 'done', so they
     fell out of every count — a failure was visible only by opening the call and
     seeing the red banner, never as "3 calls failed today". Split into the two
     that mean different things to a reader:
       failed_retryable — worth pressing the button at
       failed_permanent — will never grade; showing it as actionable would leave
                          a number that never reaches zero, and a number that
                          never reaches zero stops being read. */
  var failedRetryable = 0, failedPermanent = 0;
  for (var i = 0; i < ids.length; i += CHUNK) {
    var chunk = ids.slice(i, i + CHUNK);
    var ar = await admin.from('call_analyses').select('fathom_call_id, outcome')
      .in('fathom_call_id', chunk).eq('status', 'done');
    if (ar.error) return { closed: null, not_closed: null, ungraded: null, total: ids.length };
    (ar.data || []).forEach(function (a) {
      if (a.outcome == null) return;      // graded but no outcome → neither side
      graded++;
      if (a.outcome === 'closed') closed++; else notClosed++;
    });
    var er = await admin.from('call_analyses').select('fathom_call_id, overall_summary')
      .in('fathom_call_id', chunk).eq('status', 'error');
    if (!er.error) {
      (er.data || []).forEach(function (e) {
        if (classifyFailure(e.overall_summary, dateById[e.fathom_call_id]) === 'permanent') failedPermanent++;
        else failedRetryable++;
      });
    }
  }
  return {
    closed: closed, not_closed: notClosed, ungraded: ids.length - graded, total: ids.length,
    failed_retryable: failedRetryable, failed_permanent: failedPermanent,
  };
}

router.get('/calls', requireAuth, async function(req, res) {
  var userId = req.user.id;
  try {
    var result = await loadCallsList(getAdminClient(), userId, parseCallListOpts(req));
    res.json(result);
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[fathom] /calls fatal for user ' + userId + ':', err.message);
    res.status(500).json({ error: 'Failed to load calls' });
  }
});

// ── GET /fathom/calls/:id ────────────────────────────────────────────────────
// Powers the Call Review page. Returns ONE call plus its companion
// call_analyses row (or null) and call_highlights rows (ordered by
// sequence_order ASC). 404 if the call doesn't exist OR belongs to a
// different user — same opacity pattern as /me/sessions/:id/logs to avoid
// leaking call-id validity to unauthorized users.
//
// Two queries + JS merge (matches the /calls precedent — supabase-js v2 has
// no native JOIN; embed-via-FK was considered but adds complexity for a
// zero-or-one relationship). Highlights query is non-fatal: a transient
// call_highlights outage still surfaces the call + its analysis with
// highlights:[].
/**
 * THE CALL REVIEW PAYLOAD — ONE IMPLEMENTATION, TWO CALLERS.
 *
 * ⚠⚠ WHY THIS EXISTS: the Calls LIST could already be scoped to another user
 * (`/admin/fathom-calls/:user_id`) while the review route was ALWAYS scoped to
 * `req.user.id`. So a manager or owner could list a rep's calls perfectly and
 * every single click returned **404 "Call not found"** — the coaching page, for
 * every rep, for every manager. The list had a cross-user variant and the thing
 * it links to did not.
 *
 * ⚠ THE OWNER IS AN ARGUMENT, NEVER A REQUEST PARAMETER READ IN HERE. The
 * caller decides whose call this is: the self route passes req.user.id, the
 * admin route passes a target it has ALREADY scope-checked. That keeps
 * GET /fathom/calls/:id structurally incapable of reading someone else's call —
 * the same shape as the grading control, where adding a target parameter to the
 * self-serve route would have been one bad argument away from a leak.
 *
 * Returns { status, body } — never throws for an expected outcome.
 */
async function loadCallReview(admin, callId, ownerUserId) {
  var callResult = await admin
    .from('fathom_calls')
    /* ⚠ not_a_sales_call SELECTED: the review page renders the mark/un-mark
       button from it. Omit the column and it is undefined, the button always
       reads "unmarked", and a marked call can never be un-marked — the
       missing-column bug this codebase has now shipped four times. */
    .select('id, user_id, fathom_call_id, title, call_date, duration_seconds, recording_url, sync_status, not_a_sales_call, exclusion_reason')
    .eq('id', callId)
    .maybeSingle();
  if (callResult.error) {
    console.error('[fathom] call review fetch failed for owner ' + ownerUserId + ' call ' + callId + ': ' + callResult.error.message);
    return { status: 500, body: { error: 'Could not load call' } };
  }
  /* 404 covers both "does not exist" and "belongs to another user", so an id
     probe cannot distinguish them. The ownership check stays HERE even though
     the admin caller has already scope-checked — it is the last line of
     defence and it costs nothing. */
  if (!callResult.data || callResult.data.user_id !== ownerUserId) {
    return { status: 404, body: { error: 'Call not found' } };
  }
  var call = callResult.data;

  // Analysis row (zero-or-one). Non-fatal: render without analysis on error.
  var analysisResult = await admin
    .from('call_analyses')
    .select('status, prospect_name, overall_score, overall_summary, one_thing, outcome, outcome_source, why_outcome, why_quote, why_timestamp_seconds, one_thing_timestamp_seconds, follow_up_email, eod_summary, speaker_closer_name, intro_grade, intro_score, intro_notes, discovery_grade, discovery_score, discovery_notes, pitch_grade, pitch_score, pitch_notes, objection_grade, objection_score, objection_notes, close_grade, close_score, close_notes, what_mattered, role_inverted, coverage, prospect_context, barrier_trace')
    .eq('fathom_call_id', callId)
    .maybeSingle();
  if (analysisResult.error) {
    console.error('[fathom] call review analysis fetch failed for call ' + callId + ': ' + analysisResult.error.message);
  }
  // Older records can predate the three-sentence EOD rule. Normalize at the
  // read boundary so a closer always gets a short, fact-based note to paste.
  var analysis = analysisResult.data
    ? Object.assign({}, analysisResult.data, { eod_summary: atMostThreeSentences(analysisResult.data.eod_summary) })
    : null;

  // Highlights (zero or many). Non-fatal — render with an empty array.
  var highlightsResult = await admin
    .from('call_highlights')
    .select('id, timestamp_seconds, speaker, quote, observation, type, sequence_order, section, resolution, handling, closer_response, closer_response_verified, speaker_verified')
    .eq('fathom_call_id', callId)
    .order('timestamp_seconds', { ascending: true }).order('sequence_order', { ascending: true });
  if (highlightsResult.error) {
    console.error('[fathom] call review highlights fetch failed for call ' + callId + ': ' + highlightsResult.error.message);
  }
  /* ⚠ CHRONOLOGICAL, BY CALL TIME (Justin, live, 2026-09-05, H729): minute 1 before minute 49, so a manager
     reads the call as it happened. It was `sequence_order` — the model's OUTPUT order, asked to be
     chronological and not enforced: 552 of 1,577 calls (35%) were out of order. Sorted here in JS as well
     as in the query, so the ONE builder both review routes call cannot depend on the wire's ordering. */
  var orderedHighlights = (highlightsResult.data || []).slice().sort(function (a, b) {
    var ta = (typeof a.timestamp_seconds === 'number') ? a.timestamp_seconds : Infinity;
    var tb = (typeof b.timestamp_seconds === 'number') ? b.timestamp_seconds : Infinity;
    return (ta - tb) || ((a.sequence_order || 0) - (b.sequence_order || 0));
  });

  return { status: 200, body: {
    id:               call.id,
    fathom_call_id:   call.fathom_call_id,
    title:            call.title,
    call_date:        call.call_date,
    duration_seconds: call.duration_seconds,
    recording_url:    call.recording_url,
    sync_status:      call.sync_status,
    // ⚠ SELECTED *AND* EMITTED. Selected-but-not-emitted is the same bug as
    // emitted-but-not-selected, from the other end.
    not_a_sales_call: call.not_a_sales_call === true,
    exclusion_reason: call.exclusion_reason || null,
    analysis:         analysis,
    highlights:       orderedHighlights,
    /* H722: the missed-signal pairs, computed HERE so the self and the manager review routes
       (both call this builder) cannot disagree. Floor and closer-DQ exclusion live in the lib. */
    missed_signal_pairs: findMissedSignalPairs(orderedHighlights).map(function (p) { p.sentence = pairSentence(p); return p; }),
  } };
}

router.get('/calls/:id', requireAuth, async function(req, res) {
  var userId = req.user.id;
  var callId = req.params.id;
  if (!callId) return res.status(400).json({ error: 'call id required' });
  try {
    var out = await loadCallReview(getAdminClient(), callId, userId);
    return res.status(out.status).json(out.body);
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[fathom] /calls/:id fatal for user ' + userId + ' call ' + callId + ':', err.message);
    res.status(500).json({ error: 'Failed to load call' });
  }
});

// Exported for backend/lib/analysis-worker.js — same precedent as me.js
// (router._computeCoachingPatterns, etc.). Lib code that needs the same
// token-refresh + Fathom-fetch logic imports these rather than duplicating.
// Picking up a route file's helpers via attached underscore properties is a
// slight architectural smell but matches the established Scout pattern and
// keeps file churn minimal — if a third consumer appears (CRM client in
// v1.5.0+), the right time to extract to backend/lib/fathom-client.js is then.
router._getValidAccessToken = getValidAccessToken;
router._refreshFathomToken  = refreshFathomToken;
router._fetchMeetingsPage   = fetchMeetingsPage;
router._fetchRecordingTranscript = fetchRecordingTranscript;
router._markConnectionError = markConnectionError;
router._loadCallsList       = loadCallsList;      // shared with /admin/fathom-calls/:user_id
router._parseCallListOpts   = parseCallListOpts;
router._loadCallReview      = loadCallReview;   // shared with /admin/fathom-calls/:user_id/:call_id
router._meetingToRow        = meetingToRow;     // H700: the arrival mapper, EXECUTED by test/prospect-identity-capture.test.js

// ── DELETE /fathom/disconnect ────────────────────────────────────────────────
// Deletes the caller's OWN Fathom connection (stops syncing new calls). NEVER
// touches fathom_calls / call_analyses / call_highlights — history stays.
// Idempotent: succeeds whether or not a row existed.
router.delete('/disconnect', requireAuth, async function(req, res) {
  try {
    var admin = getAdminClient();
    var del = await admin.from('fathom_connections').delete().eq('user_id', req.user.id);
    if (del.error) throw new Error('fathom_connections delete: ' + del.error.message);
    console.log('[fathom] disconnected user ' + req.user.id + ' (history preserved)');
    res.json({ ok: true });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[fathom] disconnect error:', err.message);
    res.status(500).json({ error: 'Could not disconnect Fathom' });
  }
});

module.exports = router;
// pure helper exported for tests (log.js:_validateLogBatch pattern)
module.exports._orderBatchIds = orderBatchIds;
module.exports._pickNewestForAnalysis = pickNewestForAnalysis;
module.exports._callIdsToAnalyze = callIdsToAnalyze;
module.exports._FIRST_SYNC_ANALYZE_CAP = FIRST_SYNC_ANALYZE_CAP;
