'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('Scout AI has a tool-only question engine', () => {
  assert.ok(
    fs.existsSync(path.join(__dirname, '..', 'lib', 'scout-ai-engine.js')),
    'a question engine must constrain the model to Scout fact tools'
  );
});

const { answerQuestion } = require('../lib/scout-ai-engine');

const DEFAULT_RANGE = { from: '2026-07-01T00:00:00Z', to: '2026-09-29T23:59:59Z' };
const PROFILES = [{ user_id: 'josh-id', name: 'Josh P' }];
const FACTS = {
  window: DEFAULT_RANGE,
  filter: { phrase: 'spouse', category: null },
  objection_handle_rate: { handled: 2, total: 4, rate: 50 },
  close_rate: { closed: 1, total: 3, rate: 33 },
  handled_examples: [{ call_id: 'call-1', quote: 'My spouse needs to be part of this.' }],
  not_handled_examples: [],
};

test('casual weekly totals produce a proposal, not a count', async () => {
  for (const question of ['How many calls did our team take this week, and how many ended in a sale?', 'how many calls did we take this week and how many closed?', 'team calls taken and sales, how many this week?', 'how are our calls and closes looking so far this week?']) {
    let proposed = 0;
    const result = await answerQuestion({ question, profiles: PROFILES, defaultRange: DEFAULT_RANGE,
      create: async () => ({content:[{type:'tool_use',id:'x',name:'propose_team_week_totals',input:{scope:'own_team',period:'this_week',extra_filters:[]}}]}),
      readObjectionCohort: async () => { throw Error('must not read'); },
      proposeTeamWeek: async () => { proposed++; return {status:'confirm_team_week',answer:'Review scope',follow_up_context:{type:'confirm_team_week',token:'fixture'}}; } });
    assert.equal(result.status, 'confirm_team_week'); assert.equal(proposed, 1);
  }
});

test('structured filters, other periods and malformed intents cannot prepare an unfiltered count', async () => {
  for (const input of [
    {scope:'own_team',period:'this_week',extra_filters:['only mornings']},
    {scope:'own_team',period:'other',extra_filters:['last week']},
    {scope:'other',period:'this_week',extra_filters:[]},
    {scope:'own_team',period:'this_week'},
    {scope:'own_team',period:'this_week',extra_filters:[],unexpected:true},
  ]) {
    const result = await answerQuestion({question:'Compare calls and sales',profiles:PROFILES,defaultRange:DEFAULT_RANGE,
      create:async()=>({content:[{type:'tool_use',id:'x',name:'propose_team_week_totals',input}]}),readObjectionCohort:async()=>{},proposeTeamWeek:async()=>{throw Error('must not propose');}});
    assert.equal(result.status,'unsupported');
  }
});

test('even an omitted qualifier can only produce a scope proposal, never an automatic count', async () => {
  let counts = 0;
  const result = await answerQuestion({question:'calls and closes this week only in the morning',profiles:PROFILES,defaultRange:DEFAULT_RANGE,
    create:async()=>({content:[{type:'tool_use',id:'x',name:'propose_team_week_totals',input:{scope:'own_team',period:'this_week',extra_filters:[]}}]}),
    readObjectionCohort:async()=>{}, readTeamWeek:async()=>{counts++;},
    proposeTeamWeek:async()=>({status:'confirm_team_week',answer:'No other filters or periods will be applied. Confirm only if this matches.',follow_up_context:{type:'confirm_team_week',token:'fixture'}})});
  assert.equal(counts,0); assert.equal(result.status,'confirm_team_week'); assert.match(result.answer,/No other filters/);
});

test('scope preparation failures return an honest limitation', async () => {
  const result=await answerQuestion({question:'calls and closes this week?',profiles:PROFILES,defaultRange:DEFAULT_RANGE,
    create:async()=>({content:[{type:'tool_use',id:'x',name:'propose_team_week_totals',input:{scope:'own_team',period:'this_week',extra_filters:[]}}]}),readObjectionCohort:async()=>{},proposeTeamWeek:async()=>{throw Error('unavailable');}});
  assert.equal(result.status,'unsupported');
});

test('worst calls are not mislabeled stage examples or guaranteed timestamp playback', async () => {
  for (const question of ['Bring me the worst calls from this week and take me to the exact point in Fathom', 'show our lowest-scoring calls']) {
    const result = await answerQuestion({ question, profiles: PROFILES, defaultRange: DEFAULT_RANGE,
      create: async () => { throw Error('must not call model'); }, readObjectionCohort: async () => { throw Error('must not read'); } });
    assert.equal(result.status, 'unsupported');
    assert.match(result.answer, /not a worst-call ranking/);
    assert.match(result.answer, /not verified/);
    assert.equal(result.evidence, null);
  }
});

test('filtered call searches and single-outcome requests are not intercepted as combined team totals', async () => {
  for (const question of [
    'How many calls did our team have with partner objections and how many closed?',
    'How many of our calls closed and how many are still open?',
    'How many calls did we take and close this week?',
    'Show our closed calls and how many had fear objections'
  ]) {
    let called = false;
    await answerQuestion({ question, profiles: PROFILES, defaultRange: DEFAULT_RANGE,
      create: async () => { called = true; return { content: [{ type: 'text', text: 'Fixture response.' }] }; },
      readObjectionCohort: async () => { throw Error('unexpected read'); } });
    assert.equal(called, true, question);
  }
});

test('the model can request only a known closer and receives Scout facts before writing', async () => {
  const requests = [];
  const toolReads = [];
  const responses = [
    { content: [{ type: 'tool_use', id: 'tool-1', name: 'read_objection_cohort', input: { user_id: 'josh-id', phrase: 'spouse' } }] },
    { content: [{ type: 'text', text: 'For the last 90 days, Josh handled 2 of 4 documented spouse objections (50%). Among 3 matching prospects, 1 closed (33%).' }] },
  ];
  const result = await answerQuestion({
    question: 'What is Josh’s close rate when a spouse objection comes up?',
    profiles: PROFILES,
    defaultRange: DEFAULT_RANGE,
    model: 'fixture-model',
    create: async request => { requests.push(request); return responses.shift(); },
    readObjectionCohort: async request => { toolReads.push(request); return FACTS; },
  });
  assert.equal(result.status, 'answered');
  assert.equal(toolReads.length, 1);
  assert.deepEqual(toolReads[0], { userId: 'josh-id', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to, filter: { phrase: 'spouse', category: null } });
  assert.equal(requests.length, 2);
  assert.match(requests[0].system, /Do not use Markdown/);
  assert.equal(requests[1].messages[2].content[0].type, 'tool_result');
  assert.equal(result.evidence.close_rate.rate, 33);
});

test('a stated question range stays fixed even if the model requests different dates', async () => {
  const reads = [];
  const lockedRange = { from: '2026-10-19T12:00:00.000Z', to: '2026-10-26T12:00:00.000Z', locked: true };
  const responses = [
    { content: [{ type: 'tool_use', id: 'tool-1', name: 'read_objection_cohort', input: { user_id: 'josh-id', phrase: 'spouse', from: '2026-01-01T00:00:00.000Z', to: '2026-01-31T00:00:00.000Z' } }] },
    { content: [{ type: 'text', text: 'Josh handled 2 of 4 documented spouse objections.' }] },
  ];
  await answerQuestion({
    question: 'How did Josh do with spouse objections over the last 7 days?',
    profiles: PROFILES,
    defaultRange: lockedRange,
    model: 'fixture-model',
    create: async () => responses.shift(),
    readObjectionCohort: async request => { reads.push(request); return FACTS; },
  });
  assert.equal(reads.length, 1);
  assert.equal(reads[0].from, lockedRange.from);
  assert.equal(reads[0].to, lockedRange.to);
});

test('a hallucinated closer id is rejected before any fact read', async () => {
  let read = false;
  await assert.rejects(function () {
    return answerQuestion({
      question: 'How did Taylor do with spouse objections?',
      profiles: PROFILES,
      defaultRange: DEFAULT_RANGE,
      model: 'fixture-model',
      create: async () => ({ content: [{ type: 'tool_use', id: 'tool-1', name: 'read_objection_cohort', input: { user_id: 'made-up-id', phrase: 'spouse' } }] }),
      readObjectionCohort: async () => { read = true; return FACTS; },
    });
  }, /could not match that closer/);
  assert.equal(read, false);
});

test('an ambiguous first name asks the manager to choose before Scout reads any calls', async () => {
  let modelCalled = false;
  const result = await answerQuestion({
    question: 'Show me all of Josh’s closed calls for the last 7 days.',
    profiles: [
      { user_id: 'josh-pinner', name: 'Josh Pinner' },
      { user_id: 'joshua-pinner', name: 'Joshua Pinner' },
    ],
    defaultRange: DEFAULT_RANGE,
    model: 'fixture-model',
    create: async () => { modelCalled = true; throw new Error('must ask before reading'); },
    readObjectionCohort: async () => FACTS,
  });
  assert.equal(modelCalled, false);
  assert.equal(result.status, 'needs_closer_choice');
  assert.match(result.answer, /more than one closer named Josh/i);
  assert.deepEqual(result.follow_up_context.choices.map(function (choice) { return choice.name; }), ['Josh Pinner', 'Joshua Pinner']);
  assert.doesNotMatch(result.answer, /josh-pinner|joshua-pinner/);
});

test('a selected closer restricts the next fact read to that closer alone', async () => {
  const reads = [];
  const result = await answerQuestion({
    question: 'Show me all of Josh’s closed calls for the last 7 days.',
    profiles: [
      { user_id: 'josh-pinner', name: 'Josh Pinner' },
      { user_id: 'joshua-pinner', name: 'Joshua Pinner' },
    ],
    defaultRange: DEFAULT_RANGE,
    followUp: { type: 'closer_choice', user_id: 'josh-pinner' },
    model: 'fixture-model',
    create: async () => ({ content: [{ type: 'tool_use', id: 'calls', name: 'read_call_examples', input: { user_id: 'josh-pinner', outcome: 'closed', limit: 5 } }] }),
    readObjectionCohort: async () => FACTS,
    readCallExamples: async request => { reads.push(request); return { kind: 'call_examples', window: DEFAULT_RANGE, matching_call_count: 1, calls: [] }; },
  });
  assert.equal(reads.length, 1);
  assert.equal(reads[0].userId, 'josh-pinner');
  assert.equal(reads[0].limit, 100, 'an explicit all-calls request must not silently become a five-call sample');
  assert.equal(result.evidence.kind, 'call_examples');
});

test('the model can read the team objection overview without inventing a closer cohort', async () => {
  const requests = [];
  const reads = [];
  const responses = [
    { content: [{ type: 'tool_use', id: 'tool-team', name: 'read_team_objections', input: {} }] },
    { content: [{ type: 'text', text: 'In this date range, Timing was raised most often: 12 documented objections, with 3 handled. It was also the weakest-handled category at 25%.' }] },
  ];
  const facts = {
    kind: 'team_objection_overview', window: DEFAULT_RANGE, closer_count: 1,
    most_raised: { category: 'timing', total: 12, handled: 3, rate: 25 },
    least_handled: { category: 'timing', total: 12, handled: 3, rate: 25 },
    categories: {},
  };
  const result = await answerQuestion({
    question: 'What is the biggest objection our closers are facing?',
    profiles: PROFILES,
    defaultRange: DEFAULT_RANGE,
    model: 'fixture-model',
    create: async request => { requests.push(request); return responses.shift(); },
    readObjectionCohort: async () => { throw new Error('wrong reader'); },
    readTeamObjections: async request => { reads.push(request); return facts; },
  });
  assert.equal(result.status, 'answered');
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0], { userIds: ['josh-id'], from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to });
  assert.equal(requests[0].tools.length, 9);
  assert.ok(requests[0].tools.some(tool => tool.name === 'propose_team_week_totals'));
  assert.equal(result.evidence.most_raised.category, 'timing');
});

test('every requested tool use receives a result before the model writes again', async () => {
  const requests = [];
  const responses = [
    { content: [
      { type: 'tool_use', id: 'tool-1', name: 'read_objection_cohort', input: { user_id: 'josh-id', category: 'fear' } },
      { type: 'tool_use', id: 'tool-2', name: 'read_objection_cohort', input: { user_id: 'josh-id', category: 'timing' } },
    ] },
    { content: [{ type: 'text', text: 'Scout compared the requested saved facts.' }] },
  ];
  await answerQuestion({
    question: 'Compare Josh’s fear and timing objections.',
    profiles: PROFILES,
    defaultRange: DEFAULT_RANGE,
    model: 'fixture-model',
    create: async request => { requests.push(request); return responses.shift(); },
    readObjectionCohort: async input => Object.assign({}, FACTS, { filter: input.filter }),
  });
  assert.equal(requests[1].messages[2].content.length, 2);
  assert.deepEqual(requests[1].messages[2].content.map(block => block.tool_use_id), ['tool-1', 'tool-2']);
});

test('the model uses one team leaderboard for best handling by objection category', async () => {
  const responses = [
    { content: [{ type: 'tool_use', id: 'tool-rank', name: 'read_team_objection_leaderboard', input: { category: 'fear' } }] },
    { content: [{ type: 'text', text: 'Josh handled Fear objections best in this range.' }] },
  ];
  const reads = [];
  const result = await answerQuestion({
    question: 'What closers handle fear objections best?', profiles: PROFILES, defaultRange: DEFAULT_RANGE, model: 'fixture-model',
    create: async () => responses.shift(), readObjectionCohort: async () => FACTS,
    readTeamObjections: async () => { throw new Error('wrong reader'); },
    readTeamObjectionLeaderboard: async request => { reads.push(request); return { kind: 'team_objection_leaderboard', category: 'fear', window: DEFAULT_RANGE, leaders: [{ user_id: 'josh-id', name: 'Josh P', handled: 3, total: 4, rate: 75 }] }; },
  });
  assert.deepEqual(reads[0], { userIds: ['josh-id'], namesByUserId: { 'josh-id': 'Josh P' }, category: 'fear', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to });
  assert.equal(result.evidence.leaders[0].rate, 75);
});

test('the model reads Scout’s canonical close rate for a known closer', async () => {
  const reads = [];
  const responses = [
    { content: [{ type: 'tool_use', id: 'tool-close-rate', name: 'read_closer_close_rate', input: { user_id: 'josh-id' } }] },
    { content: [{ type: 'text', text: 'Josh closed 4 of 10 prospects (40%) in this date range.' }] },
  ];
  const result = await answerQuestion({
    question: 'What is Josh’s closing rate?', profiles: PROFILES, defaultRange: DEFAULT_RANGE, model: 'fixture-model',
    create: async () => responses.shift(), readObjectionCohort: async () => FACTS,
    readCloserCloseRate: async request => { reads.push(request); return { kind: 'closer_close_rate', window: DEFAULT_RANGE, close_rate: { closed: 4, total: 10, pct: 40 } }; },
  });
  assert.deepEqual(reads, [{ userId: 'josh-id', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to }]);
  assert.equal(result.evidence.close_rate.pct, 40);
});

test('the model can rank the authorized group’s earned Discovery scores', async () => {
  const reads = [];
  const responses = [
    { content: [{ type: 'tool_use', id: 'tool-discovery', name: 'read_stage_performance', input: { stage: 'discovery' } }] },
    { content: [{ type: 'text', text: 'Josh has the lowest measured Discovery score in this group.' }] },
  ];
  const result = await answerQuestion({
    question: 'What closers need help with Discovery?', profiles: PROFILES, defaultRange: DEFAULT_RANGE, model: 'fixture-model',
    create: async () => responses.shift(), readObjectionCohort: async () => FACTS,
    readStagePerformance: async request => { reads.push(request); return { kind: 'stage_performance', stage: 'discovery', window: DEFAULT_RANGE, closers: [{ user_id: 'josh-id', name: 'Josh P', score: 62, graded_calls: 10 }] }; },
  });
  assert.deepEqual(reads, [{ userIds: ['josh-id'], namesByUserId: { 'josh-id': 'Josh P' }, userId: null, stage: 'discovery', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to }]);
  assert.equal(result.evidence.stage, 'discovery');
});

test('the model uses one complete stage read for who needs the most coaching overall', async () => {
  const reads = [];
  const responses = [
    { content: [{ type: 'tool_use', id: 'tool-priority', name: 'read_stage_performance', input: {} }] },
    { content: [{ type: 'text', text: 'Ava needs the most help with Discovery.' }] },
  ];
  const result = await answerQuestion({
    question: 'What closer needs the most coaching and in which area?', profiles: PROFILES, defaultRange: DEFAULT_RANGE, model: 'fixture-model',
    create: async () => responses.shift(), readObjectionCohort: async () => FACTS,
    readStagePerformance: async request => {
      reads.push(request);
      return { kind: 'stage_performance', stage: null, window: DEFAULT_RANGE, priority: { ties: [{ user_id: 'josh-id', name: 'Josh P', stage: 'discovery', label: 'Discovery', score: 62, graded_calls: 10 }] }, closers: [] };
    },
  });
  assert.deepEqual(reads, [{ userIds: ['josh-id'], namesByUserId: { 'josh-id': 'Josh P' }, userId: null, stage: null, from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to }]);
  assert.equal(result.evidence.priority.ties[0].stage, 'discovery');
  assert.deepEqual(result.follow_up_context, {
    type: 'stage_choices',
    actions: [{ type: 'stage_drilldown', user_id: 'josh-id', stage: 'discovery', label: 'Discovery', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to }],
  });
  assert.match(result.answer, /lowest measured coaching area is Josh P · Discovery/);
});

test('a performance-and-coaching question leads with the lowest close rate and a repeated factual gap', async () => {
  const result = await answerQuestion({
    question: 'What closer needs the most coaching and in which area?', profiles: PROFILES, defaultRange: DEFAULT_RANGE, model: 'fixture-model',
    create: async () => { throw new Error('the direct diagnosis should not ask the model to choose a metric'); },
    readObjectionCohort: async () => FACTS,
    readTeamCloseRateLeaderboard: async () => ({
      kind: 'team_close_rate_leaderboard', window: DEFAULT_RANGE,
      closers: [{ user_id: 'josh-id', name: 'Josh P', closed: 2, total: 15, pct: 13 }],
    }),
    readCloserObjectionOverview: async () => ({
      kind: 'closer_objection_overview', window: DEFAULT_RANGE, closer: { user_id: 'josh-id', name: 'Josh P' },
      categories: {
        fear: { category: 'fear', handled: 4, total: 10, rate: 40 },
        partner: { category: 'partner', handled: 1, total: 8, rate: 13 },
      },
    }),
    readCallExamples: async request => ({
      kind: 'call_examples', window: DEFAULT_RANGE, filter: request.filter, calls: [{
        call_id: 'missed-1', prospect_name: 'Avery', call_date: DEFAULT_RANGE.to, outcome: 'lost',
        objection: { category: 'partner', resolution: 'unhandled', quote: 'I need to ask my partner.', closer_response: 'What would your partner need to see?' },
      }],
    }),
  });
  assert.equal(result.status, 'answered');
  assert.equal(result.evidence.kind, 'performance_coaching_diagnosis');
  assert.equal(result.evidence.close_rate.pct, 13);
  assert.equal(result.evidence.coaching_focus.category, 'partner');
  assert.match(result.answer, /Josh P has the lowest close rate/);
  assert.match(result.answer, /Partner objections are the strongest repeated coaching opportunity/);
  assert.match(result.answer, /does not prove it caused the low close rate/i);
});

test('a tied coaching priority saves one factual next action for every tied stage', async () => {
  const responses = [
    { content: [{ type: 'tool_use', id: 'tool-priority', name: 'read_stage_performance', input: {} }] },
    { content: [{ type: 'text', text: 'Josh’s lowest earned score is Objection Handling.' }] },
  ];
  const result = await answerQuestion({
    question: 'What closer needs the most coaching and in which area?', profiles: PROFILES, defaultRange: DEFAULT_RANGE, model: 'fixture-model',
    create: async () => responses.shift(), readObjectionCohort: async () => FACTS,
    readStagePerformance: async () => ({
      kind: 'stage_performance', stage: null, window: DEFAULT_RANGE,
      priority: { ties: [
        { user_id: 'josh-id', name: 'Josh P', stage: 'objection', label: 'Objection Handling', score: 62, graded_calls: 10 },
        { user_id: 'josh-id', name: 'Josh P', stage: 'close', label: 'Close', score: 62, graded_calls: 12 },
      ] }, closers: [],
    }),
  });
  assert.deepEqual(result.follow_up_context, {
    type: 'stage_choices',
    actions: [
      { type: 'stage_drilldown', user_id: 'josh-id', stage: 'objection', label: 'Objection Handling', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to },
      { type: 'stage_drilldown', user_id: 'josh-id', stage: 'close', label: 'Close', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to },
    ],
  });
  assert.match(result.answer, /scores do not establish that one area causes the other/);
});

test('an affirmative answer to tied priorities asks for a factual stage choice instead of repeating or guessing', async () => {
  const result = await answerQuestion({
    question: 'yes', profiles: PROFILES, defaultRange: DEFAULT_RANGE, model: 'fixture-model',
    create: async () => { throw new Error('a tie must not return to the model'); },
    readObjectionCohort: async () => FACTS,
    followUp: {
      type: 'stage_choices', actions: [
        { type: 'stage_drilldown', user_id: 'josh-id', stage: 'objection', label: 'Objection Handling', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to },
        { type: 'stage_drilldown', user_id: 'josh-id', stage: 'close', label: 'Close', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to },
      ],
    },
  });
  assert.match(result.answer, /Choose an area to review/);
  assert.equal(result.follow_up_context.actions.length, 2);
});

test('an affirmative stage choice opens the exact saved stage evidence for any call area', async () => {
  const stageReads = [];
  const exampleReads = [];
  const result = await answerQuestion({
    question: 'yes', profiles: PROFILES, defaultRange: DEFAULT_RANGE, model: 'fixture-model',
    create: async () => { throw new Error('a selected stage must not return to the model'); },
    readObjectionCohort: async () => FACTS,
    readStagePerformance: async request => { stageReads.push(request); return { kind: 'stage_performance', window: DEFAULT_RANGE, stage: 'close', closers: [{ user_id: 'josh-id', name: 'Josh P', score: 62, graded_calls: 12 }] }; },
    readStageExamples: async request => { exampleReads.push(request); return { kind: 'stage_examples', window: DEFAULT_RANGE, stage: 'close', examples: [{ call_id: 'call-1', exchange: [{ label: 'Closer asks', quote: 'Are you ready to move forward?' }] }] }; },
    followUp: { type: 'stage_drilldown', user_id: 'josh-id', stage: 'close', label: 'Close', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to },
  });
  assert.deepEqual(stageReads, [{ userIds: ['josh-id'], namesByUserId: { 'josh-id': 'Josh P' }, userId: 'josh-id', stage: 'close', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to }]);
  assert.deepEqual(exampleReads, [{ userIds: ['josh-id'], namesByUserId: { 'josh-id': 'Josh P' }, userId: 'josh-id', stage: 'close', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to }]);
  assert.equal(result.evidence.kind, 'stage_drilldown');
  assert.equal(result.evidence.stage, 'close');
  assert.match(result.answer, /Close earned score is 62/);
});

test('the model can return a closer’s saved Discovery exchange without inventing coaching', async () => {
  const reads = [];
  const responses = [
    { content: [{ type: 'tool_use', id: 'tool-discovery-example', name: 'read_stage_examples', input: { user_id: 'josh-id', stage: 'discovery' } }] },
    { content: [{ type: 'text', text: 'Scout found one saved Discovery exchange for Josh in this date range.' }] },
  ];
  const result = await answerQuestion({
    question: 'Show me a Discovery call for Josh.', profiles: PROFILES, defaultRange: DEFAULT_RANGE, model: 'fixture-model',
    create: async () => responses.shift(), readObjectionCohort: async () => FACTS,
    readStageExamples: async request => { reads.push(request); return { kind: 'stage_examples', stage: 'discovery', window: DEFAULT_RANGE, examples: [{ call_id: 'call-1', exchange: [] }] }; },
  });
  assert.deepEqual(reads, [{ userIds: ['josh-id'], namesByUserId: { 'josh-id': 'Josh P' }, userId: 'josh-id', stage: 'discovery', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to }]);
  assert.equal(result.evidence.kind, 'stage_examples');
});

test('the model can return real recent not-handled objection calls instead of refusing the question', async () => {
  const reads = [];
  const responses = [
    { content: [{ type: 'tool_use', id: 'tool-calls', name: 'read_call_examples', input: { user_id: 'josh-id', category: 'partner', handling: 'not_handled', limit: 5 } }] },
    { content: [{ type: 'text', text: 'Scout found one recent Partner objection that was not handled for Josh.' }] },
  ];
  const result = await answerQuestion({
    question: 'Give me five recent examples of Josh failing to handle a Partner objection.', profiles: PROFILES, defaultRange: DEFAULT_RANGE, model: 'fixture-model',
    create: async () => responses.shift(), readObjectionCohort: async () => FACTS,
    readCallExamples: async request => {
      reads.push(request);
      return { kind: 'call_examples', window: DEFAULT_RANGE, calls: [{ call_id: 'call-1', outcome: 'lost', objection: { category: 'partner', resolution: 'unhandled' } }] };
    },
  });
  assert.deepEqual(reads, [{ userId: 'josh-id', filter: { phrase: null, category: 'partner', handling: 'not_handled', outcome: null }, limit: 5, from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to }]);
  assert.equal(result.evidence.kind, 'call_examples');
  assert.equal(result.evidence.calls[0].objection.resolution, 'unhandled');
});

test('an unnamed request for call examples searches the authorized team instead of demanding a closer', async () => {
  const reads = [];
  const responses = [
    { content: [{ type: 'tool_use', id: 'team-calls', name: 'read_call_examples', input: { user_id: 'josh-id', category: 'partner', handling: 'not_handled', outcome: 'lost', limit: 5 } }] },
    { content: [{ type: 'text', text: 'Here are five recent team examples.' }] },
  ];
  await answerQuestion({
    question: 'Show me five calls that did not close because the Partner objection was not handled.',
    profiles: PROFILES,
    defaultRange: DEFAULT_RANGE,
    model: 'fixture-model',
    create: async () => responses.shift(),
    readObjectionCohort: async () => { throw new Error('wrong reader'); },
    readCallExamples: async request => {
      reads.push(request);
      return { kind: 'call_examples', window: DEFAULT_RANGE, filter: request.filter, matching_call_count: 0, calls: [] };
    },
  });
  assert.deepEqual(reads[0].userIds, ['josh-id']);
  assert.equal(reads[0].userId, null);
});

test('the model translates calls that did not close into Lost calls, not a mixed outcome list', async () => {
  const reads = [];
  const responses = [
    { content: [{ type: 'tool_use', id: 'tool-calls', name: 'read_call_examples', input: { user_id: 'josh-id', outcome: 'lost', limit: 5 } }] },
    { content: [{ type: 'text', text: 'Scout found five recent calls for Josh that did not close on that call.' }] },
  ];
  await answerQuestion({
    question: 'Give me the last five calls Josh took that did not close.', profiles: PROFILES, defaultRange: DEFAULT_RANGE, model: 'fixture-model',
    create: async () => responses.shift(), readObjectionCohort: async () => FACTS,
    readCallExamples: async request => { reads.push(request); return { kind: 'call_examples', window: DEFAULT_RANGE, calls: [] }; },
  });
  assert.deepEqual(reads, [{ userId: 'josh-id', filter: { phrase: null, category: null, handling: null, outcome: 'lost' }, limit: 5, from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to }]);
});

test('the model can compare one closer’s saved handled and not-handled objection patterns', async () => {
  const reads = [];
  const responses = [
    { content: [{ type: 'tool_use', id: 'tool-comparison', name: 'read_objection_coaching_comparison', input: { user_id: 'josh-id', category: 'fear' } }] },
    { content: [{ type: 'text', text: 'When Fear worked for Josh, he isolated the concern before offering a path forward. When it did not, he answered before confirming the real blocker.' }] },
  ];
  const facts = {
    kind: 'objection_coaching_comparison', window: DEFAULT_RANGE, closer: { user_id: 'josh-id', name: 'Josh P' }, category: 'fear',
    handle_rate: { handled: 2, total: 5, rate: 40 },
    when_handled: 'He confirmed the concern was the only blocker before offering a path forward.',
    when_not_handled: 'He answered the concern before confirming whether it was the real blocker.',
    handled_examples: [{ call_id: 'handled-1', quote: 'I cannot afford it.' }],
    not_handled_examples: [{ call_id: 'missed-1', quote: 'It is too expensive.' }],
  };
  const result = await answerQuestion({
    question: 'How does Josh handle Fear when it works, and what happens when he does not?', profiles: PROFILES, defaultRange: DEFAULT_RANGE, model: 'fixture-model',
    create: async () => responses.shift(), readObjectionCohort: async () => FACTS,
    readObjectionCoachingComparison: async request => { reads.push(request); return facts; },
  });
  assert.deepEqual(reads, [{ userId: 'josh-id', name: 'Josh P', category: 'fear', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to }]);
  assert.equal(result.evidence.when_handled, facts.when_handled);
  assert.equal(result.evidence.not_handled_examples[0].call_id, 'missed-1');
});

test('a follow-up gets prior user questions as context but still requires a fresh Scout tool read', async () => {
  const requests = [];
  const responses = [
    { content: [{ type: 'tool_use', id: 'tool-follow-up', name: 'read_team_objection_leaderboard', input: { category: 'fear' } }] },
    { content: [{ type: 'text', text: 'Scout re-checked the saved Fear evidence.' }] },
  ];
  await answerQuestion({
    question: 'Show three of those calls.',
    priorQuestions: ['What closers handle Fear objections best?'],
    profiles: PROFILES,
    defaultRange: DEFAULT_RANGE,
    model: 'fixture-model',
    create: async request => { requests.push(request); return responses.shift(); },
    readObjectionCohort: async () => { throw new Error('wrong reader'); },
    readTeamObjectionLeaderboard: async () => ({ kind: 'team_objection_leaderboard', category: 'fear', window: DEFAULT_RANGE, leaders: [] }),
  });
  assert.match(requests[0].messages[0].content, /Earlier user question: What closers handle Fear objections best\?/);
  assert.match(requests[0].messages[0].content, /Current user question: Show three of those calls\./);
  assert.deepEqual(requests[0].tool_choice, { type: 'any' });
  assert.equal(requests[1].messages[2].content[0].type, 'tool_result');
});

test('an affirmative answer to an objection drilldown follows the saved action instead of repeating the stage summary', async () => {
  const reads = [];
  const result = await answerQuestion({
    question: 'yes',
    followUp: { type: 'objection_drilldown', user_id: 'josh-id', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to },
    profiles: PROFILES,
    defaultRange: DEFAULT_RANGE,
    model: 'fixture-model',
    create: async () => { throw new Error('the saved action must not ask the model to guess what yes means'); },
    readObjectionCohort: async () => FACTS,
    readCloserObjectionOverview: async request => {
      reads.push(['overview', request]);
      return {
        kind: 'closer_objection_overview', window: DEFAULT_RANGE,
        closer: { user_id: 'josh-id', name: 'Josh P' },
        most_raised: { category: 'fear', total: 8, handled: 3, rate: 38 },
        least_handled: { category: 'partner', total: 5, handled: 1, rate: 20 },
        categories: { fear: { category: 'fear', total: 8, handled: 3, rate: 38 }, partner: { category: 'partner', total: 5, handled: 1, rate: 20 } },
      };
    },
    readObjectionCoachingComparison: async request => {
      reads.push(['comparison', request]);
      return {
        kind: 'objection_coaching_comparison', window: DEFAULT_RANGE, closer: { user_id: 'josh-id', name: 'Josh P' }, category: 'partner',
        handle_rate: { handled: 1, total: 5, rate: 20 },
        when_handled: 'He confirmed the prospect was personally ready before discussing the partner.',
        when_not_handled: 'He accepted the partner as the stopping point without learning what the partner needed.',
        handled_examples: [], not_handled_examples: [],
      };
    },
  });
  assert.deepEqual(reads, [
    ['overview', { userId: 'josh-id', name: 'Josh P', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to }],
    ['comparison', { userId: 'josh-id', name: 'Josh P', category: 'partner', from: DEFAULT_RANGE.from, to: DEFAULT_RANGE.to }],
  ]);
  assert.equal(result.evidence.kind, 'objection_drilldown');
  assert.match(result.answer, /Partner/);
  assert.doesNotMatch(result.answer, /Would you like/i);
});
