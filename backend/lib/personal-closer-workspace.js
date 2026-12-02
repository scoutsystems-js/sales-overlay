'use strict';

// A manager or owner can also be an active closer. Keep that distinction in
// one place so navigation and the protected Follow-Up routes agree.
async function hasPersonalCloserWorkspace(client, userId) {
  const result = await client.from('fathom_calls').select('id')
    .eq('user_id', userId)
    .not('not_a_sales_call', 'is', true)
    .is('duplicate_of', null)
    .limit(1);
  if (result.error) throw new Error(result.error.message);
  return (result.data || []).length > 0;
}

module.exports = { hasPersonalCloserWorkspace };
