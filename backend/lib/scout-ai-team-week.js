'use strict';

// Literal EST is UTC-05:00 year-round, including summer.
function estWeek(now) {
  const instant = new Date(now);
  if (!Number.isFinite(instant.getTime())) throw new Error('Invalid current time');
  const local = new Date(instant.getTime() - 5 * 60 * 60 * 1000);
  const daysSinceMonday = (local.getUTCDay() + 6) % 7;
  const start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - daysSinceMonday, 5);
  return { from: new Date(start).toISOString(), to: instant.toISOString() };
}

function estLabel(value) {
  return new Date(Date.parse(value) - 5 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

async function resolveOwnTeam(admin, actor, resolveTeam) {
  if (!actor || !actor.id || !['manager', 'owner'].includes(actor.role)) throw new Error('Team scope unavailable');
  // Do not accept a client-provided team selector on this natural-language path.
  const team = await resolveTeam(admin, { user: { id: actor.id, role: actor.role }, query: {} });
  // The existing resolver's member reads are not paged. At the API row cap we
  // cannot establish completeness, so refuse rather than return a partial team.
  if (!team || team.mode !== 'own' || team.keyId !== actor.id || !Array.isArray(team.memberIds) || !team.memberIds.length || team.memberIds.length >= 1000 || !team.memberIds.includes(actor.id) || team.memberIds.some(id => typeof id !== 'string' || !id) || new Set(team.memberIds).size !== team.memberIds.length) throw new Error('Team scope unavailable');
  return team;
}

async function readTeamWeek({ admin, actor, resolveTeam, aggregateWindow, now, expectedMembers }) {
  const team = await resolveOwnTeam(admin, actor, resolveTeam);
  const same = ids => JSON.stringify([...ids].sort()) === JSON.stringify([...expectedMembers].sort());
  if (expectedMembers && !same(team.memberIds)) throw new Error('Team changed');
  const window = estWeek(now);
  const result = await aggregateWindow(admin, team.memberIds, window.from, window.to);
  if (!result || !result.rep) throw new Error('Team totals unavailable');
  let graded = 0, closed = 0;
  for (const id of team.memberIds) {
    const rep = result.rep[id];
    if (!rep || !Number.isSafeInteger(rep.calls_analyzed) || rep.calls_analyzed < 0 || !Number.isSafeInteger(rep.close_won) || rep.close_won < 0 || rep.close_won > rep.calls_analyzed) throw new Error('Team totals unavailable');
    graded += rep.calls_analyzed;
    closed += rep.close_won;
  }
  if (expectedMembers && !same((await resolveOwnTeam(admin, actor, resolveTeam)).memberIds)) throw new Error('Team changed');
  return { graded, closed, window };
}

module.exports = { estWeek, estLabel, resolveOwnTeam, readTeamWeek };
