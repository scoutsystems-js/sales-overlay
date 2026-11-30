'use strict';

// A backdate is a paid, one-time right for one closer. It is separate from
// the source connection so reconnecting never creates history access.
async function claimBackdateEntitlement(admin, userId) {
  var q = await admin.from('backdate_entitlements')
    .update({ used_at: new Date().toISOString() })
    .eq('user_id', userId).is('used_at', null).select('user_id').maybeSingle();
  if (q.error) throw new Error('backdate entitlement claim failed: ' + q.error.message);
  return !!q.data;
}

async function grantTeamBackdateEntitlement(admin, managerId, userId) {
  var billing = await admin.from('company_billing')
    .select('backdate_closer_seats, backdate_assigned_seats, status')
    .eq('company_head_id', managerId).maybeSingle();
  if (billing.error) throw new Error('backdate billing lookup failed: ' + billing.error.message);
  var row = billing.data;
  if (!row || (row.status !== 'active' && row.status !== 'trialing')
      || !row.backdate_closer_seats || row.backdate_assigned_seats >= row.backdate_closer_seats) return false;
  var claimed = await admin.from('company_billing').update({
    backdate_assigned_seats: row.backdate_assigned_seats + 1,
    updated_at: new Date().toISOString(),
  }).eq('company_head_id', managerId).eq('backdate_assigned_seats', row.backdate_assigned_seats)
    .select('company_head_id').maybeSingle();
  if (claimed.error) throw new Error('backdate seat allocation failed: ' + claimed.error.message);
  if (!claimed.data) return false;
  var insert = await admin.from('backdate_entitlements').insert({
    user_id: userId, company_head_id: managerId, source: 'team_purchase',
  });
  if (insert.error) throw new Error('backdate entitlement save failed: ' + insert.error.message);
  return true;
}

module.exports = { claimBackdateEntitlement, grantTeamBackdateEntitlement };
