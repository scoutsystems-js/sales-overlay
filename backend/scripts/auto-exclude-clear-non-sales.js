#!/usr/bin/env node
/*
 * Apply the automatic no-sales rule to calls graded before it shipped. Default
 * is a read-only plan. Pass --apply only after reviewing its count. Human
 * decisions always win; a merely unclosed sales conversation is never a target.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const autoExclusion = require('../lib/sales-call-auto-exclusion');
const { markNotSalesCall } = require('../lib/not-sales-mark');

const APPLY = process.argv.includes('--apply');
const keys = fs.readFileSync(path.join(__dirname, '..', '..', 'API Keys.md'), 'utf8');
const pick = (name) => {
  const match = keys.match(new RegExp(name + '\\s*[=:]\\s*([^\\s`]+)'));
  return match ? match[1] : null;
};

async function main() {
  const admin = createClient(pick('SUPABASE_URL'), pick('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
  const analyses = [];
  for (let from = 0; ; from += 1000) {
    const verdictRead = await admin.from('call_analyses')
      .select('fathom_call_id, user_id, sales_call_verdict, sales_call_reason_class, sales_call_reason, overall_summary, stage_eligibility')
      .eq('status', 'done')
      .order('fathom_call_id', { ascending: true })
      .range(from, from + 999);
    if (verdictRead.error) throw new Error('read analyses: ' + verdictRead.error.message);
    analyses.push(...(verdictRead.data || []));
    if ((verdictRead.data || []).length < 1000) break;
  }

  const candidates = analyses.filter((row) => autoExclusion.fromAnalysis(row).excluded);
  const callsById = new Map();
  for (let i = 0; i < candidates.length; i += 100) {
    const ids = candidates.slice(i, i + 100).map((row) => row.fathom_call_id);
    const read = await admin.from('fathom_calls')
      .select('id, user_id, not_a_sales_call, not_sales_marked_by, exclusion_reason')
      .in('id', ids);
    if (read.error) throw new Error('read calls: ' + read.error.message);
    (read.data || []).forEach((call) => callsById.set(call.id, call));
  }

  const targets = [];
  const skipped = { human: 0, already: 0, missing: 0 };
  candidates.forEach((row) => {
    const call = callsById.get(row.fathom_call_id);
    if (!call) { skipped.missing++; return; }
    if (call.not_sales_marked_by) { skipped.human++; return; }
    if (!autoExclusion.canApply(call)) { skipped.already++; return; }
    targets.push({ call, decision: autoExclusion.fromAnalysis(row) });
  });

  console.log('automatic no-sales findings: ' + candidates.length);
  console.log('to exclude: ' + targets.length + ' · already excluded: ' + skipped.already + ' · human decision kept: ' + skipped.human + ' · missing: ' + skipped.missing);
  if (!APPLY) { console.log('Plan only. Pass --apply to make these exclusions.'); return; }

  let applied = 0;
  for (const target of targets) {
    await markNotSalesCall(admin, {
      callId: target.call.id,
      ownerId: target.call.user_id,
      marked: true,
      source: 'system',
      exclusionReason: target.decision.reason,
      reanalyze: false,
    });
    applied++;
  }
  console.log('excluded: ' + applied + '/' + targets.length);
}

main().catch((error) => { console.error('FAILED: ' + ((error && error.message) || 'unknown')); process.exit(1); });
