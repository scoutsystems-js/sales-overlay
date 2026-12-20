'use strict';
const crypto = require('node:crypto');
const { estWeek, estLabel, resolveOwnTeam, readTeamWeek } = require('./scout-ai-team-week');

const CONFIRM_TEXT = 'Confirm weekly team totals';
const TTL_MS = 120000;

function createWeekConfirmations({ resolveTeam, aggregateWindow, authorize, clock = () => Date.now() }) {
  const slots = new Map();
  const epochs = new Map();
  const nonce = () => crypto.randomBytes(32).toString('hex');
  function start(actor) {
    const now = clock();
    for (const [id, slot] of slots) if (now - slot.started > TTL_MS) { slots.delete(id); epochs.delete(id); }
    if (slots.size >= 1000 && !slots.has(actor.id)) throw new Error('Confirmation unavailable');
    const epoch = nonce();
    slots.set(actor.id, { epoch, started: now });
    epochs.set(actor.id, epoch);
    return epoch;
  }
  async function propose(admin, actor, profiles, epoch) {
    const slot = slots.get(actor.id);
    if (!slot || slot.epoch !== epoch || clock() - slot.started > TTL_MS) throw new Error('Confirmation expired');
    if (!await authorize(admin, actor)) throw new Error('Authorization changed');
    const team = await resolveOwnTeam(admin, actor, resolveTeam);
    const names = team.memberIds.map(id => (profiles || []).find(p => p.user_id === id));
    if (names.some(p => !p || typeof p.name !== 'string' || !p.name.trim()) || new Set(names.map(p => p.name.trim().toLowerCase())).size !== names.length) throw new Error('Team members unavailable');
    if (slots.get(actor.id) !== slot || clock() - slot.started > TTL_MS) throw new Error('Confirmation expired');
    // The displayed boundary has second precision, so the queried cutoff must
    // not quietly include fractions of a second beyond what was confirmed.
    const asOf = new Date(Math.floor(clock() / 1000) * 1000).toISOString();
    const window = estWeek(asOf);
    const token = nonce();
    Object.assign(slot, { token, actorRole: actor.role, members: team.memberIds.slice(), window, asOf });
    return { status:'confirm_team_week', answer:'Please confirm: ' + (team.label || 'your team') + ' (' + names.map(p => p.name).join(', ') + '), ' + estLabel(window.from) + ' through ' + estLabel(window.to) + ' EST (UTC−05:00), as of the time shown. No other filters or periods will be applied. If you wanted another condition or period, do not confirm. Scout will count graded calls and calls recorded as closed, not all calls or verified sales; ungraded calls and missing recordings may be absent, and graded calls can include no-shows.', evidence:null, follow_up_context:{ type:'confirm_team_week', token } };
  }
  async function confirm(admin, actor, question, context) {
    const slot = slots.get(actor.id);
    // Consume synchronously, before any asynchronous read, including failures.
    slots.delete(actor.id);
    try {
    if (!slot || !context || Object.keys(context).sort().join(',') !== 'token,type' || context.type !== 'confirm_team_week' || question !== CONFIRM_TEXT || typeof context.token !== 'string' || context.token !== slot.token || actor.role !== slot.actorRole || clock() - slot.started > TTL_MS || clock() < slot.started || estWeek(clock()).from !== slot.window?.from) throw new Error('Confirmation expired or changed');
    if (!await authorize(admin, actor)) throw new Error('Authorization changed');
    const result = await readTeamWeek({ admin, actor, resolveTeam, aggregateWindow, now:slot.asOf, expectedMembers:slot.members });
    if (!await authorize(admin, actor)) throw new Error('Authorization changed');
    if (clock() - slot.started > TTL_MS || clock() < slot.started || estWeek(clock()).from !== slot.window.from || epochs.get(actor.id) !== slot.epoch) throw new Error('Confirmation expired or changed');
    return { status:'answered', answer:'From ' + estLabel(result.window.from) + ' through ' + estLabel(result.window.to) + ' EST (UTC−05:00), as of the time shown, Scout graded ' + result.graded + ' team calls; ' + result.closed + (result.closed === 1 ? ' was' : ' were') + ' recorded as closed. This is a partial count, not all calls or verified sales: ungraded calls and missing recordings may be absent. Graded calls can include no-shows.', evidence:{kind:'team_week_graded',window:result.window}, follow_up_context:null };
    } finally { if (slot && epochs.get(actor.id) === slot.epoch) epochs.delete(actor.id); }
  }
  return { start, propose, confirm };
}
module.exports = { createWeekConfirmations, CONFIRM_TEXT, TTL_MS };
