'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { calendarStore } = require('./helpers/calendar-store');
const { createCalendarService, appointmentSyncRange } = require('../lib/calendar-service');
const { SCOPES } = require('../lib/google-calendar');
const config = { clientId: 'client', clientSecret: 'secret', redirectUri: 'https://example.com/calendar/callback', key: Buffer.alloc(32, 7).toString('base64') };
const range = { from: '2026-09-07', to: '2026-09-11' };
function setup() {
  const db = calendarStore({ user_profiles: [{ user_id: 'rep', active: true }] });
  const google = {
    exchange: async () => ({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, scope: SCOPES.join(' ') }),
    refresh: async () => ({ access_token: 'new-access', expires_in: 3600 }),
    revoke: async () => true,
    calendars: async () => [{ id: 'primary@example.com', name: 'Primary', time_zone: 'America/New_York', primary: true },
      { id: 'shared@example.com', name: 'Shared', time_zone: 'America/New_York', primary: false }],
    events: async () => [{ id: 'one', status: 'confirmed', summary: 'Jordan Prospect', description: 'Booked by GHL https://links.soberlivingriches.com/booking/123',
      extendedProperties: { private: { calendarId: 'calendar', eventId: 'event', linkedCalendarId: 'linked', userCalendarId: 'user-calendar', userId: 'user' } },
      start: { dateTime: '2026-09-10T14:00:00Z' }, end: { dateTime: '2026-09-10T15:00:00Z' } }],
  };
  return { db, google, service: createCalendarService(db, google, config) };
}
async function connect(service) {
  const { state } = await service.begin('rep');
  await service.complete(state, 'code');
}

test('OAuth state is expiring and single-use; tokens encrypted and never returned by status', async () => {
  const { service, db } = setup();
  const { state } = await service.begin('rep');
  assert.notEqual(db.tables.google_calendar_oauth_states[0].state_hash, state);
  await service.complete(state, 'code');
  await assert.rejects(service.complete(state, 'code'), /invalid_state/);
  const status = await service.status('rep');
  assert.deepEqual(status, { connected: true, last_sync_at: null, sync_error: false, sync_health: 'waiting' });
  assert.doesNotMatch(JSON.stringify(status), /access_token|refresh_token|refresh-secret|title_contains|snapshot/);
  assert.doesNotMatch(JSON.stringify(db.tables.google_calendar_connections), /"access"|"refresh"/);
  const pending = await service.begin('rep');
  db.tables.google_calendar_oauth_states[0].expires_at = '2020-01-01T00:00:00.000Z';
  await assert.rejects(service.complete(pending.state, 'code'), /invalid_state/);
});

test('calendar status reports sync health without exposing provider errors', async () => {
  const { service, db } = setup();
  await connect(service);
  db.tables.google_calendar_connections[0].last_sync_at = '2026-12-20T00:40:42.000Z';
  db.tables.google_calendar_connections[0].last_sync_error = 'private provider detail';
  const status = await service.status('rep');
  assert.equal(status.last_sync_at, '2026-12-20T00:40:42.000Z');
  assert.equal(status.sync_error, true);
  assert.doesNotMatch(JSON.stringify(status), /private provider detail/);
});

test('calendar sync health distinguishes first sync, delay, error, and invalid timestamps', async () => {
  const { service, db } = setup();
  await connect(service);
  const connection = db.tables.google_calendar_connections[0];
  const now = Date.now();
  connection.connected_at = new Date(now - 1000).toISOString();
  assert.equal((await service.status('rep')).sync_health, 'waiting');
  connection.connected_at = new Date(now - 5 * 3600000).toISOString();
  assert.equal((await service.status('rep')).sync_health, 'delayed');
  connection.last_sync_at = new Date(now - 3600000).toISOString();
  assert.equal((await service.status('rep')).sync_health, 'recent');
  connection.last_sync_at = new Date(now - 5 * 3600000).toISOString();
  assert.equal((await service.status('rep')).sync_health, 'delayed');
  connection.last_sync_at = 'invalid';
  assert.equal((await service.status('rep')).sync_health, 'unknown');
  connection.last_sync_at = new Date(now + 3600000).toISOString();
  assert.equal((await service.status('rep')).sync_health, 'unknown');
  connection.last_sync_error = 'private detail';
  assert.equal((await service.status('rep')).sync_health, 'error');
});

test('connecting a calendar automatically shares its appointment count with the rep’s current manager', async () => {
  const { service, db } = setup();
  db.tables.user_profiles[0].managed_by = 'manager';
  db.tables.user_profiles.push({ user_id: 'manager', role: 'manager', active: true });
  await connect(service);
  const connection = db.tables.google_calendar_connections[0];
  assert.equal(connection.share_scheduled_count, true);
  assert.equal(connection.share_manager_id, 'manager');
  const shared = await service.sharedCount({ id: 'manager', role: 'manager' }, 'rep', range);
  assert.equal(shared.status, 'ready');
  assert.equal(shared.count, 1);
});

test('partial Google consent and deactivated users cannot finish connecting', async () => {
  const { service, google, db } = setup();
  google.exchange = async () => ({ access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: SCOPES[0] });
  await assert.rejects(connect(service), /google_scope_missing/);
  assert.equal(db.tables.google_calendar_connections?.length || 0, 0);
  db.tables.user_profiles[0].active = false;
  await assert.rejects(connect(service), /account_unavailable/);
});

test('connected owner inspects the primary calendar without setup or event persistence', async () => {
  const { service, google, db } = setup();
  await assert.rejects(service.inspect('rep', range), /not_connected/);
  await connect(service);
  db.calls.length = 0;
  const result = await service.inspect('rep', range);
  assert.equal(result.calendar.name, 'Primary');
  assert.equal(result.scheduled_ghl_appointment_count, 1);
  assert.match(result.appointments[0].description, /^Booked by GHL/);
  assert.ok(db.calls.every(call => call.action === 'select'), 'inspection only reads connection state');
  assert.equal(db.tables.google_calendar_connections[0].snapshot, null);
  assert.equal(db.tables.google_calendar_connections[0].calendar_id, null);
  assert.equal(db.tables.google_calendar_connections[0].title_contains, null);
  google.calendars = async () => [{ id: 'shared', name: 'Shared', time_zone: 'America/New_York', primary: false }];
  await assert.rejects(service.inspect('rep', range), /calendar_not_available/);
});

test('inspection reports only current scheduled GHL appointments, never every calendar event', async () => {
  const { service, google } = setup();
  google.events = async () => [
    { id: 'ghl', status: 'confirmed', summary: 'Prospect', description: 'https://links.soberlivingriches.com/booking/123',
      extendedProperties: { private: { calendarId: 'calendar', eventId: 'event', linkedCalendarId: 'linked', userCalendarId: 'user-calendar', userId: 'user' } },
      start: { dateTime: '2026-09-10T14:00:00Z' }, end: { dateTime: '2026-09-10T15:00:00Z' } },
    { id: 'saleskick', status: 'confirmed', summary: 'Not a Scout booking', description: 'https://app.saleskick.com/booking/456',
      extendedProperties: { private: { calendarId: 'calendar', eventId: 'event', linkedCalendarId: 'linked', userCalendarId: 'user-calendar', userId: 'user' } },
      start: { dateTime: '2026-09-10T16:00:00Z' }, end: { dateTime: '2026-09-10T17:00:00Z' } },
    { id: 'internal', status: 'confirmed', summary: 'Internal team meeting',
      start: { dateTime: '2026-09-10T18:00:00Z' }, end: { dateTime: '2026-09-10T19:00:00Z' } },
  ];
  await connect(service);
  const result = await service.inspect('rep', range);
  assert.equal(result.scheduled_ghl_appointment_count, 1);
  assert.deepEqual(result.appointments.map(event => event.title), ['Prospect']);
  assert.equal(result.event_count, undefined);
  assert.equal(result.events, undefined);
});

test('refresh preserves a Google refresh token when the response does not rotate it', async () => {
  const { service, google, db } = setup();
  await connect(service);
  const conn = db.tables.google_calendar_connections[0];
  const saved = conn.refresh_token_encrypted;
  conn.expires_at = '2020-01-01T00:00:00.000Z';
  let received;
  google.refresh = async (_config, token) => { received = token; return { access_token: 'new', expires_in: 3600 }; };
  assert.equal((await service.inspect('rep', range)).scheduled_ghl_appointment_count, 1);
  assert.equal(received, 'refresh');
  assert.equal(conn.refresh_token_encrypted, saved);
});

test('disconnect revokes the Google grant; a provider failure still removes local tokens', async () => {
  const { service, google, db } = setup();
  await connect(service);
  let revoked;
  google.revoke = async token => { revoked = token; return true; };
  assert.equal((await service.disconnect('rep')).revoked, true);
  assert.equal(revoked, 'refresh');
  await connect(service);
  google.revoke = async () => { throw new Error('offline'); };
  assert.equal((await service.disconnect('rep')).revoked, false);
  assert.equal(db.tables.google_calendar_connections.length, 0);
});

test('disconnect wins over an in-flight inspection and no event data is served afterward', async () => {
  const { service, db, google } = setup();
  await connect(service);
  google.events = async () => { await service.disconnect('rep'); return []; };
  await assert.rejects(service.inspect('rep', range), /connection_changed/);
  assert.equal(db.tables.google_calendar_connections.length, 0);
  assert.deepEqual(await service.status('rep'), { connected: false });
});

test('disconnect also wins over an authorization exchange already in flight', async () => {
  const { service, google, db } = setup();
  let release, started;
  const exchanging = new Promise(resolve => { started = resolve; });
  const original = google.exchange;
  google.exchange = async (...args) => { started(); await new Promise(resolve => { release = resolve; }); return original(...args); };
  const connecting = connect(service);
  await exchanging;
  const disconnecting = service.disconnect('rep');
  release();
  await Promise.all([connecting, disconnecting]);
  assert.equal(db.tables.google_calendar_connections.length, 0);
});

test('background appointment capture uses exact 90-day primary-calendar date bounds', () => {
  assert.deepEqual(appointmentSyncRange(new Date('2026-09-13T16:00:00Z'), 'America/New_York'), {
    from: '2026-06-15', to: '2026-12-12',
  });
  assert.deepEqual(appointmentSyncRange(new Date('2026-01-01T00:15:00Z'), 'America/Los_Angeles'), {
    from: '2025-10-02', to: '2026-03-31',
  });
});

test('background capture records both 90-day bounds but not provider-padding events outside them', async () => {
  const { service, google, db } = setup();
  const base = (await google.events())[0];
  google.appointmentEvents = async () => [
    { ...base, id: 'provider-padding', start: { dateTime: '2026-06-14T04:00:00Z' }, end: { dateTime: '2026-06-14T05:00:00Z' } },
    { ...base, id: 'ninety-days-back', start: { dateTime: '2026-06-15T04:00:00Z' }, end: { dateTime: '2026-06-15T05:00:00Z' } },
    { ...base, id: 'ninety-days-forward', start: { dateTime: '2026-12-12T05:00:00Z' }, end: { dateTime: '2026-12-12T06:00:00Z' } },
    { ...base, id: 'provider-padding-after', start: { dateTime: '2026-12-13T05:00:00Z' }, end: { dateTime: '2026-12-13T06:00:00Z' } },
  ];
  await connect(service);
  await service.syncAll(new Date('2026-09-13T16:00:00Z'));
  assert.deepEqual(db.tables.calendar_appointments.map(row => row.provider_event_id), ['ninety-days-back', 'ninety-days-forward']);
  assert.deepEqual(db.tables.calendar_appointments.map(row => row.scheduled_calendar_date), ['2026-06-15', '2026-12-12']);
});

test('background capture uses the primary calendar date when an included instant is on the preceding UTC day', async () => {
  const { service, google, db } = setup();
  const base = (await google.events())[0];
  google.calendars = async () => [{ id: 'primary@example.com', name: 'Primary', time_zone: 'Pacific/Auckland', primary: true }];
  google.appointmentEvents = async () => [{ ...base, id: 'auckland-first-day',
    start: { dateTime: '2026-06-15T12:30:00Z' }, end: { dateTime: '2026-06-15T13:30:00Z' } }];
  await connect(service);
  await service.syncAll(new Date('2026-09-13T16:00:00Z'));
  assert.equal(db.tables.calendar_appointments.length, 1);
  assert.equal(db.tables.calendar_appointments[0].scheduled_calendar_date, '2026-06-16');
});

test('a captured appointment stays durable when a later out-of-window deleted observation has no timed start', async () => {
  const { service, google, db } = setup();
  const base = (await google.events())[0];
  google.appointmentEvents = async () => [{ ...base, id: 'ninety-days-back', start: { dateTime: '2026-06-15T04:00:00Z' }, end: { dateTime: '2026-06-15T05:00:00Z' } }];
  await connect(service);
  await service.syncAll(new Date('2026-09-13T16:00:00Z'));
  google.appointmentEvents = async () => [{ id: 'ninety-days-back', status: 'cancelled', updated: '2026-12-14T16:00:00Z',
    start: { date: '2026-06-15' }, end: { date: '2026-06-16' } }];
  await service.syncAll(new Date('2026-12-14T16:00:00Z'));
  assert.equal(db.tables.calendar_appointments.length, 1);
  assert.equal(db.tables.calendar_appointments[0].scheduled_calendar_date, '2026-06-15');
  assert.equal(db.tables.calendar_appointment_history.length, 2);
  assert.equal(db.tables.calendar_appointment_history[1].source_observation, 'not_qualifying');
});

test('background sync keeps one occurrence and its minimal update history after disconnect', async () => {
  const { service, google, db } = setup();
  let providerEvent = (await google.events())[0];
  let receivedRange;
  google.appointmentEvents = async (_token, _calendarId, rangeArg) => {
    receivedRange = rangeArg;
    return [providerEvent];
  };
  await connect(service);
  const first = await service.syncAll(new Date('2026-09-13T16:00:00Z'));
  assert.deepEqual(receivedRange, { from: '2026-06-15', to: '2026-12-12' });
  assert.equal(first.total, 1);
  assert.equal(first.ok, 1);
  assert.equal(first.appointments_recorded, 1);
  assert.equal(db.tables.calendar_appointments.length, 1);
  assert.equal(db.tables.calendar_appointment_history.length, 1);

  providerEvent = {
    ...providerEvent,
    summary: 'Changed unverified title',
    updated: '2026-09-13T17:00:00Z',
    start: { dateTime: '2026-09-11T15:00:00Z' },
    end: { dateTime: '2026-09-11T16:00:00Z' },
  };
  await service.syncAll(new Date('2026-09-13T18:00:00Z'));
  assert.equal(db.tables.calendar_appointments.length, 1, 'a source update is still one occurrence');
  assert.equal(db.tables.calendar_appointment_history.length, 2, 'both minimal source states remain');
  assert.equal(db.tables.calendar_appointments[0].unverified_title, 'Changed unverified title');
  await service.disconnect('rep');
  assert.equal(db.tables.google_calendar_connections.length, 0);
  assert.equal(db.tables.calendar_appointments.length, 1, 'disconnect keeps account history');
  assert.equal(db.tables.calendar_appointment_history.length, 2);
});

test('retained appointments reconcile against late calls after calendar disconnect without another Google read', async () => {
  const { service, db, google } = setup();
  await connect(service);
  db.tables.calendar_appointments = [{
    id: 'appointment-late', user_id: 'rep', provider_calendar_id: 'primary@example.com', provider_event_id: 'event-late',
    provider_occurrence_key: 'a'.repeat(64), scheduled_calendar_date: '2026-09-10', scheduled_time_zone: 'America/New_York',
    zoom_meeting_id: '81234567890', matched_call_id: null,
  }];
  db.tables.calendar_appointment_history = [];
  db.tables.fathom_calls = [{ id: 'call-late', user_id: 'rep', meeting_id: '81234567890', call_date: '2026-09-10T14:00:00Z' }];
  await service.disconnect('rep');
  let googleReads = 0;
  google.calendars = async () => { googleReads += 1; return []; };
  const result = await service.syncAll(new Date('2026-09-13T18:00:00Z'));
  assert.equal(googleReads, 0);
  assert.equal(result.disconnected_owners_reconciled, 1);
  assert.equal(db.tables.calendar_appointments[0].matched_call_id, 'call-late');
});

test('stored reconciliation still runs when a connected owner Google read fails', async () => {
  const { service, db, google } = setup();
  await connect(service);
  db.tables.calendar_appointments = [{
    id: 'appointment-late', user_id: 'rep', provider_calendar_id: 'primary@example.com', provider_event_id: 'event-late',
    provider_occurrence_key: 'a'.repeat(64), scheduled_calendar_date: '2026-09-10', scheduled_time_zone: 'America/New_York',
    zoom_meeting_id: '81234567890', matched_call_id: null,
  }];
  db.tables.calendar_appointment_history = [];
  db.tables.fathom_calls = [{ id: 'call-late', user_id: 'rep', meeting_id: '81234567890', call_date: '2026-09-10T14:00:00Z' }];
  google.calendars = async () => { throw new Error('google_unavailable'); };
  const result = await service.syncAll(new Date('2026-09-13T18:00:00Z'));
  assert.equal(result.errors, 1);
  assert.equal(result.owners_reconciled, 1);
  assert.equal(result.reconciliation_errors, 0);
  assert.equal(db.tables.calendar_appointments[0].matched_call_id, 'call-late');
});
