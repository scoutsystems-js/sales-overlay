'use strict';

// Experimental policy only; no production route invokes it. Callers must load
// fresh, authoritative profiles, team membership, portal binding and mappings.
function validTeam(team) {
  return !!(team && typeof team.keyId === 'string' && team.keyId && Array.isArray(team.memberIds));
}

function canInstall(actor, team) {
  return !!(actor && actor.active === true && ['manager', 'owner'].includes(actor.role)
    && validTeam(team) && actor.id === team.keyId && team.memberIds.includes(actor.id));
}

function canSeeRecord(context, record) {
  const { actor, team, binding, mapping } = context || {};
  if (!actor || actor.active !== true || !validTeam(team) || !team.memberIds.includes(actor.id)) return false;
  if (!binding || binding.teamId !== team.keyId || typeof binding.portalId !== 'string' || !binding.portalId) return false;
  if (!record || record.portalId !== binding.portalId || typeof record.ownerId !== 'string' || !record.ownerId) return false;
  if (!mapping || !Object.prototype.hasOwnProperty.call(mapping, record.ownerId)) return false;
  const owner = mapping[record.ownerId];
  if (typeof owner !== 'string' || !team.memberIds.includes(owner)) return false;
  if (actor.id === team.keyId && ['manager', 'owner'].includes(actor.role)) return true;
  return actor.role === 'user' && actor.id === owner;
}

module.exports = { canInstall, canSeeRecord };
