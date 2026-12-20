'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { estWeek, readTeamWeek } = require('../lib/scout-ai-team-week');
const { _aggregateWindow } = require('../lib/team-analytics');
const { _resolveTeam } = require('../routes/team');

test('week begins Monday at 05:00 UTC in both winter and summer', () => {
  assert.equal(estWeek('2026-01-05T04:59:59Z').from, '2025-12-29T05:00:00.000Z');
  assert.equal(estWeek('2026-01-05T05:00:00Z').from, '2026-01-05T05:00:00.000Z');
  assert.equal(estWeek('2026-07-06T04:59:59Z').from, '2026-06-29T05:00:00.000Z');
  assert.equal(estWeek('2026-07-06T05:00:00Z').from, '2026-07-06T05:00:00.000Z');
});

function syntheticAdmin() {
  const calls = [
    ['c1','manager','real-1','2026-07-06T05:00:00Z',false,null],
    ['c2','rep-a','real-2','2026-07-07T05:00:00Z',false,null],
    ['c3','rep-a','real-3','2026-07-08T05:00:00Z',false,null],
    ['outside','rep-b','real-4','2026-07-08T05:00:00Z',false,null],
    ['before','rep-a','real-5','2026-07-06T04:59:59Z',false,null],
    ['excluded','rep-a','real-6','2026-07-08T05:00:00Z',true,null],
    ['duplicate','rep-a','real-7','2026-07-08T05:00:00Z',false,'c1'],
    ['demo','rep-a','demo-1','2026-07-08T05:00:00Z',false,null],
    ['ungraded','rep-a','real-8','2026-07-08T05:00:00Z',false,null],
  ].map(([id,user_id,fathom_call_id,call_date,not_a_sales_call,duplicate_of]) => ({id,user_id,fathom_call_id,call_date,not_a_sales_call,duplicate_of}));
  const analyses = ['c1','c2','c3','outside','before','excluded','duplicate','demo'].map((id,i) => ({fathom_call_id:id,status:'done',outcome: i === 0 || i === 3 ? 'closed' : i === 2 ? 'no_show' : 'follow_up'}));
  const profiles = [{user_id:'manager',managed_by:null,team_name:'Synthetic'}, {user_id:'rep-a',managed_by:'manager'}, {user_id:'rep-b',managed_by:'manager-b'}];
  return { from(table) {
    const filters = [];
    let lo = 0, hi = 999;
    const q = {
      select() { return q; }, order() { return q; },
      in(k, values) { filters.push(row => values.includes(row[k])); return q; },
      eq(k, value) { filters.push(row => row[k] === value); return q; },
      gte(k, value) { filters.push(row => Date.parse(row[k]) >= Date.parse(value)); return q; },
      lte(k, value) { filters.push(row => Date.parse(row[k]) <= Date.parse(value)); return q; },
      not(k, op, value) { assert.equal(op, 'is'); filters.push(row => row[k] !== value); return q; },
      is(k, value) { filters.push(row => row[k] === value); return q; },
      range(from, to) { lo = from; hi = to; return q; },
      maybeSingle() { const data = (table === 'user_profiles' ? profiles : []).filter(row => filters.every(fn => fn(row))); return Promise.resolve({data:data[0] || null,error:null}); },
      then(resolve, reject) { const rows = table === 'fathom_calls' ? calls : table === 'call_analyses' ? analyses : table === 'user_profiles' ? profiles : []; const data = rows.filter(row => filters.every(fn => fn(row))).slice(lo, hi + 1); return Promise.resolve({data,error:null}).then(resolve,reject); },
    };
    return q;
  } };
}

test('existing analytics count only authorized, eligible graded calls and recorded closes', async () => {
  const result = await readTeamWeek({ admin: syntheticAdmin(), actor: {id:'manager',role:'manager'}, now:'2026-07-09T00:00:00Z',
    resolveTeam: _resolveTeam,
    aggregateWindow: _aggregateWindow });
  assert.equal(result.graded, 3); // includes the graded no-show; excludes missing analysis
  assert.equal(result.closed, 1);
});

test('unscoped owner group, malformed counts and query failures fail closed', async () => {
  const common = {admin:{},actor:{id:'owner',role:'owner'},now:'2026-07-09T00:00:00Z'};
  await assert.rejects(readTeamWeek({...common,resolveTeam:async()=>({mode:'all',memberIds:['owner','rep-b']}),aggregateWindow:async()=>{throw Error('must not read');}}));
  await assert.rejects(readTeamWeek({...common,resolveTeam:async()=>({mode:'own',keyId:'owner',memberIds:['owner', ...Array.from({length:999},(_,i)=>'rep-'+i)]}),aggregateWindow:async()=>{throw Error('must not read');}}), /Team scope unavailable/);
  await assert.rejects(readTeamWeek({...common,resolveTeam:async()=>({mode:'own',keyId:'owner',memberIds:['owner']}),aggregateWindow:async()=>({rep:{owner:{calls_analyzed:0,close_won:1}}})}));
  await assert.rejects(readTeamWeek({...common,resolveTeam:async()=>({mode:'own',keyId:'owner',memberIds:['owner']}),aggregateWindow:async()=>{throw Error('read failed');}}));
});
