const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { requireAuth } = require('../middleware/auth');
const { CHUNK } = require('../lib/chunk');
const { hasPersonalCloserWorkspace } = require('../lib/personal-closer-workspace');
const { closingLikelihood } = require('../lib/followup-likelihood');
const { atMostThreeSentences } = require('../lib/three-sentence-summary');

const router = express.Router();
let adminClient = null;

function admin() {
  if (adminClient) return adminClient;
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Supabase admin not configured');
  }
  adminClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  return adminClient;
}

async function requirePersonalCloserWorkspace(req, res, next) {
  try {
    if (!await hasPersonalCloserWorkspace(admin(), req.user.id)) {
      return res.status(403).json({ error: 'Follow-Up Center is available for accounts with personal closer call history.' });
    }
    next();
  } catch (error) {
    console.error('[follow-ups] personal workspace check failed:', error.message);
    res.status(500).json({ error: 'Could not verify Follow-Up Center access' });
  }
}

async function allRows(queryFactory) {
  const rows = [];
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const result = await queryFactory().range(from, from + pageSize - 1);
    if (result.error) throw new Error(result.error.message);
    rows.push(...(result.data || []));
    if ((result.data || []).length < pageSize) return rows;
  }
}

function newer(a, b) {
  return !b || new Date(a.call_date || 0).getTime() > new Date(b.call_date || 0).getTime();
}

function recordStatus(outcome) {
  if (outcome === 'follow_up') return 'follow_up';
  if (outcome === 'closed') return 'closed';
  if (outcome === 'lost') return 'lost';
  if (outcome === 'no_show') return 'no_show';
  if (outcome === 'disqualified') return 'disqualified';
  return 'needs_review';
}

function schedulingState(analysis) {
  const facts = analysis && analysis.manager_followup_facts && analysis.manager_followup_facts.facts;
  return facts && typeof facts.state === 'string' ? facts.state : null;
}

async function buyingSignalCounts(client, callIds) {
  const counts = new Map();
  for (let i = 0; i < callIds.length; i += CHUNK) {
    const result = await client.from('call_highlights').select('fathom_call_id')
      .in('fathom_call_id', callIds.slice(i, i + CHUNK)).eq('type', 'buying_signal');
    if (result.error) throw new Error(result.error.message);
    (result.data || []).forEach(function (highlight) {
      counts.set(highlight.fathom_call_id, (counts.get(highlight.fathom_call_id) || 0) + 1);
    });
  }
  return counts;
}

async function loadFollowupRecords(client, userId) {
  const prospects = await allRows(function () {
    return client.from('prospects').select('id, display_name, human_name, created_at')
      .eq('user_id', userId).is('merged_into', null).order('created_at', { ascending: false });
  });
  if (!prospects.length) return [];

  const calls = await allRows(function () {
    return client.from('fathom_calls').select('id, prospect_id, call_date')
      .eq('user_id', userId).not('not_a_sales_call', 'is', true).is('duplicate_of', null)
      .not('prospect_id', 'is', null).order('call_date', { ascending: false, nullsFirst: false });
  });
  const callsByProspect = new Map();
  calls.forEach(function (call) {
    if (!callsByProspect.has(call.prospect_id)) callsByProspect.set(call.prospect_id, []);
    callsByProspect.get(call.prospect_id).push(call);
  });

  const callIds = calls.map(function (call) { return call.id; });
  const analyses = [];
  for (let i = 0; i < callIds.length; i += CHUNK) {
    const result = await client.from('call_analyses')
      .select('fathom_call_id, status, outcome, overall_summary, eod_summary, why_outcome, manager_followup_facts')
      .in('fathom_call_id', callIds.slice(i, i + CHUNK));
    if (result.error) throw new Error(result.error.message);
    analyses.push(...(result.data || []));
  }
  const analysisByCall = new Map(analyses.map(function (analysis) { return [analysis.fathom_call_id, analysis]; }));
  const signalCountByCall = await buyingSignalCounts(client, callIds);

  return prospects.map(function (prospect) {
    const prospectCalls = callsByProspect.get(prospect.id) || [];
    let latestCall = null;
    let latestAnalyzedCall = null;
    let closedCall = null;
    prospectCalls.forEach(function (call) {
      if (newer(call, latestCall)) latestCall = call;
      const analysis = analysisByCall.get(call.id);
      if (analysis && analysis.status === 'done') {
        if (newer(call, latestAnalyzedCall)) latestAnalyzedCall = call;
        if (analysis.outcome === 'closed' && newer(call, closedCall)) closedCall = call;
      }
    });
    const statusCall = closedCall || latestAnalyzedCall || latestCall;
    const analysis = statusCall ? analysisByCall.get(statusCall.id) : null;
    const buyingSignalCount = prospectCalls.reduce(function (total, call) {
      return total + (signalCountByCall.get(call.id) || 0);
    }, 0);
    return {
      prospect_id: prospect.id,
      prospect_name: prospect.human_name || prospect.display_name || 'Unnamed prospect',
      status: recordStatus(analysis && analysis.outcome),
      last_call_at: statusCall && statusCall.call_date || null,
      last_call_id: statusCall && statusCall.id || null,
      notes: atMostThreeSentences(analysis && (analysis.eod_summary || analysis.overall_summary || analysis.why_outcome) || null),
      closing_likelihood: closingLikelihood({
        outcome: analysis && analysis.outcome,
        buying_signal_count: buyingSignalCount,
        scheduling_state: schedulingState(analysis),
      }),
    };
  }).filter(function (record) { return record.last_call_id; })
    .sort(function (a, b) { return new Date(b.last_call_at || 0) - new Date(a.last_call_at || 0); });
}

// This is deliberately a personal closer workspace, not an alternate team
// report. A manager or owner with their own calls can use it, but every query
// remains scoped to that signed-in person's records.
router.get('/', requireAuth, requirePersonalCloserWorkspace, async function (req, res) {
  try {
    const records = await loadFollowupRecords(admin(), req.user.id);
    const counts = records.reduce(function (total, record) {
      total.total += 1;
      if (record.status === 'follow_up') total.follow_up += 1;
      if (record.status === 'closed') total.closed += 1;
      return total;
    }, { total: 0, follow_up: 0, closed: 0 });
    res.json({ records: records, counts: counts });
  } catch (error) {
    console.error('[follow-ups] load failed:', error.message);
    res.status(500).json({ error: 'Could not load follow-up records' });
  }
});

router.post('/prospects/:prospectId/updates', requireAuth, requirePersonalCloserWorkspace, async function (req, res) {
  const prospectId = String(req.params.prospectId || '');
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body || body.length > 1200) return res.status(400).json({ error: 'Update must be between 1 and 1,200 characters.' });
  try {
    const client = admin();
    const prospect = await client.from('prospects').select('id').eq('id', prospectId).eq('user_id', req.user.id).is('merged_into', null).maybeSingle();
    if (prospect.error) throw new Error(prospect.error.message);
    if (!prospect.data) return res.status(404).json({ error: 'Prospect not found' });
    const insert = await client.from('prospect_followup_updates').insert({ prospect_id: prospectId, user_id: req.user.id, body: body })
      .select('id, prospect_id, body, created_at').single();
    if (insert.error) throw new Error(insert.error.message);
    res.status(201).json({ update: insert.data });
  } catch (error) {
    console.error('[follow-ups] update failed:', error.message);
    res.status(500).json({ error: 'Could not save this update' });
  }
});

module.exports = router;
module.exports._recordStatus = recordStatus;
module.exports._loadFollowupRecords = loadFollowupRecords;
module.exports._requirePersonalCloserWorkspace = requirePersonalCloserWorkspace;
module.exports._schedulingState = schedulingState;
