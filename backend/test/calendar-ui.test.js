'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { renderComputed } = require('./helpers/electron-render');
const web = path.join(__dirname, '../web');

test('Calendar and Account request new script URLs after the health update', () => {
  const calendar = fs.readFileSync(path.join(web, 'calendar.html'), 'utf8');
  const dashboard = fs.readFileSync(path.join(web, 'dashboard.html'), 'utf8');
  for (const [html, file] of [[calendar, 'scout-calendar.js'], [calendar, 'scout-calendar-health.js'],
    [dashboard, 'scout-calendar-account.js'], [dashboard, 'scout-calendar-health.js']]) {
    assert.ok(html.includes('/js/' + file + '?v=calendar-health-20261220'), file + ' needs its updated URL');
    assert.ok(!html.includes('/js/' + file + '"'), file + ' must not use the old cached URL');
  }
});

function html(connected = true, health = {}) {
  const source = fs.readFileSync(path.join(web, 'calendar.html'), 'utf8');
  return source.replace(/<link[^>]+href="\/css\/[^>]+>/g, '')
    .replace('<script src="/js/scout-calendar-health.js?v=calendar-health-20261220"></script>', '<script>' + fs.readFileSync(path.join(web, 'js/scout-calendar-health.js'), 'utf8') + '</script>')
    .replace('<script src="/js/scout-auth.js"></script>', `<script>window.__inspectionCalls=0;window.ScoutAuth={getSession:()=>({access_token:'test'}),authHeader:()=>({Authorization:'Bearer test'})};
    window.fetch=async function(url){let data=url.includes('/inspection')?(window.__inspectionCalls++,{scheduled_ghl_appointment_count:1,from:'2026-09-10',to:'2026-09-16',calendar:{name:'Primary',time_zone:'America/New_York'},appointments:[{title:'<img src=x onerror=alert(1)>',description:'Created from GHL',status:'confirmed',event_type:'default',start:'2026-09-10T14:00:00.000Z',end:'2026-09-10T15:00:00.000Z',all_day:false,organizer:{email:'owner@example.com',self:true},creator:{email:'owner@example.com',self:true},attendees:[{email:'prospect@example.com',response_status:'accepted'}],source:{title:'HighLevel appointment',host:'app.gohighlevel.com'},conference:{type:'hangoutsMeet',name:'Google Meet'},extended_property_keys:{private:['calendarId','eventId','linkedCalendarId','userCalendarId','userId'],shared:[]},recurring:false}]}):url.includes('/status')?Object.assign({configured:true,connected:${connected},connect_origin:location.origin},${JSON.stringify(health)}):{ok:true,revoked:true};return {ok:true,json:async()=>data}};</script>`)
    .replace('<script src="/js/scout-calendar.js?v=calendar-health-20261220" defer></script>', '<script>' + fs.readFileSync(path.join(web, 'js/scout-calendar.js'), 'utf8') + '</script>')
    .replace('</head>', '<style>' + fs.readFileSync(path.join(web, 'css/style.css'), 'utf8') + fs.readFileSync(path.join(web, 'css/calendar.css'), 'utf8') + '</style></head>');
}

for (const [health, phrase] of [
  [{sync_health:'waiting'}, /waiting for.*first.*sync/i],
  [{sync_health:'recent',last_sync_at:'2026-12-20T00:40:42Z'}, /last successful.*sync/i],
  [{sync_health:'delayed',last_sync_at:'2026-12-20T00:40:42Z'}, /sync may be delayed/i],
  [{sync_health:'error',sync_error:true,last_sync_at:'2026-12-20T00:40:42Z'}, /sync needs attention/i],
  [{sync_health:'unknown',last_sync_at:'invalid'}, /sync status unavailable/i],
]) test('Calendar and Account render health ' + health.sync_health, () => {
  const account = fs.readFileSync(path.join(web, 'js/scout-calendar-account.js'), 'utf8');
  const page = html(true, health).replace('</body>', '<div id="accountHost"></div><script>' + account + ';window.ScoutCalendarAccount.mount(document.getElementById("accountHost"));</script></body>');
  const result = renderComputed(page, `(async()=>{await new Promise(r=>setTimeout(r,100));return {calendar:document.getElementById('calendarConnection').textContent,account:document.getElementById('accountHost').textContent}})()`);
  assert.match(result.calendar, phrase);
  assert.match(result.account, phrase);
  assert.doesNotMatch(result.calendar + result.account, /Invalid Date/);
  if (health.sync_health === 'error') assert.match(result.calendar, /last successful.*sync/i);
});

test('Account distinguishes unavailable setup from a disconnected calendar', () => {
  const account = fs.readFileSync(path.join(web, 'js/scout-calendar-account.js'), 'utf8');
  const page = `<div id="disabled"></div><div id="disconnected"></div><script>
    window.ScoutAuth={authHeader:()=>({})};let calls=0;
    window.fetch=async()=>({ok:true,json:async()=>++calls===1?{configured:false,connected:false}:{configured:true,connected:false}});
    ${account}
    (async()=>{await window.ScoutCalendarAccount.mount(document.getElementById('disabled'));await window.ScoutCalendarAccount.mount(document.getElementById('disconnected'))})()
  </script>`;
  const result = renderComputed(page, `(async()=>{await new Promise(r=>setTimeout(r,80));return {disabled:document.getElementById('disabled').textContent,disabledButton:!!document.querySelector('#disabled button'),disconnectedButton:document.querySelector('#disconnected button')?.textContent}})()`);
  assert.match(result.disabled, /not enabled yet/i);
  assert.equal(result.disabledButton, false);
  assert.match(result.disconnectedButton, /Connect Google Calendar/);
});

for (const followups of [null, {_error:'offline'}, {counts:{},records:[]}]) {
  test('Follow-Up Center keeps Calendar reachable for ' + (followups === null ? 'loading' : followups._error ? 'error' : 'loaded'), () => {
    const dashboard = fs.readFileSync(path.join(web, 'dashboard.html'), 'utf8');
    const start = dashboard.indexOf('  function renderFollowups()');
    const end = dashboard.indexOf('  // ═══ EOD Report view', start);
    const source = dashboard.slice(start, end);
    const page = '<div id="content"></div><script>var state={followups:' + JSON.stringify(followups) + ',followupsLoading:true,followupFilters:{}}; function loadFollowups(){} function renderFollowupRows(){} function escapeHtml(x){return x} function followupSortHeader(){return "<th></th>"}' + source + ';state.followupsLoading=' + (followups === null) + ';renderFollowups();</script>';
    const result = renderComputed(page, `(()=>{const a=document.querySelector('#content a[href="/calendar.html"]');return a ? {text:a.textContent,href:a.getAttribute('href')} : null})()`);
    assert.ok(result, 'Calendar link remains visible');
    assert.match(result.text, /calendar/i);
  });
}

for (const width of [1400, 390]) test('scheduled GHL appointments render safely at ' + width + 'px', () => {
  const result = renderComputed(html(), `(async()=>{
    await new Promise(resolve=>setTimeout(resolve,100));
    const text=document.getElementById('calendarResults').textContent;
    const disclosure=document.querySelector('#calendarResults details');
    disclosure.querySelector('summary').click();
    return {text,overflow:document.documentElement.scrollWidth>innerWidth,open:disclosure.open,
      injected:!!document.querySelector('#calendarResults img'),inspectionCalls:window.__inspectionCalls};
  })()`, { width });
  assert.match(result.text, /1 scheduled GHL appointment/);
  assert.match(result.text, /not calls taken or first bookings/i);
  assert.doesNotMatch(result.text, /Dentist|Internal team meeting/);
  assert.match(result.text, /Created from GHL/);
  assert.match(result.text, /owner@example.com/);
  assert.match(result.text, /app\.gohighlevel\.com/);
  assert.equal(result.open, true);
  assert.equal(result.injected, false);
  assert.equal(result.overflow, false);
  assert.equal(result.inspectionCalls, 1, 'connected owners inspect automatically on arrival');
});

test('clear private data-use copy appears before Connect and no classifier setup is offered', () => {
  const source = fs.readFileSync(path.join(web, 'calendar.html'), 'utf8');
  const result = renderComputed(html(false), `(async()=>{
    await new Promise(resolve=>setTimeout(resolve,80));
    return {text:document.body.textContent,connection:document.getElementById('calendarConnection').textContent,
      hasFilter:!!document.getElementById('calendarTitleFilter'),hasScope:!!document.getElementById('calendarScope'),inspectionCalls:window.__inspectionCalls};
  })()`, { width: 390 });
  assert.ok(source.indexOf('id="calendarDataUse"') < source.indexOf('id="calendarConnection"'));
  assert.match(result.text, /visible only to you/i);
  assert.match(result.text, /manager and Scout admins can see how many appointments you have/i);
  assert.doesNotMatch(result.text, /If you choose to share/i);
  assert.match(result.text, /keeps only a minimal appointment history/i);
  assert.match(result.text, /does not save descriptions, meeting links, attendee names or arrays/i);
  assert.match(result.connection, /Connect Google Calendar/);
  assert.equal(result.hasFilter, false);
  assert.equal(result.hasScope, false);
  assert.equal(result.inspectionCalls, 0);
  assert.doesNotMatch(source, /Scheduled Calls|Team calls|sales appointment title/i);
});

test('My Team links to counts for the selected team without changing coaching', () => {
  const dashboard = fs.readFileSync(path.join(web, 'dashboard.html'), 'utf8');
  const start = dashboard.indexOf('function renderTeamMembersView()');
  const end = dashboard.indexOf('function teamMembersScope()', start);
  assert.ok(start >= 0 && end > start);
  const source = dashboard.slice(start, end);
  let markup;
  const order = [];
  new Function('document', 'state', 'ensureTeamDefaultRange', 'observatoryTitleHtml', 'teamControlsHtml', 'teamMembersBodyHtml', 'observeObservatoryLayout', source.split('  function teamMembersScope')[0] + ';renderTeamMembersView();')(
    {getElementById:()=>({set innerHTML(value){markup=value}})},
    {teamContext:{},teamOverview:{},teamSelected:'selected-team'},()=>{},
    ()=>{order.push('header');return '';},()=>{order.push('controls');return '';},()=>'',()=>{}
  );
  assert.deepEqual(order, ['header', 'controls'], 'the company header must register before the shared controls');
  assert.match(markup, /team-calendar\.html\?team=selected-team/);
  assert.match(markup, /Scheduled Appointments/);
});

test('calendar connection automatically shares only the appointment count, with no second sharing control', () => {
  const source = fs.readFileSync(path.join(web, 'js/scout-calendar.js'), 'utf8');
  const result = renderComputed(html(), `(async()=>{await new Promise(r=>setTimeout(r,50));return document.getElementById('calendarConnection').textContent})()`, { width: 390 });
  assert.doesNotMatch(source, /calendarShare|\/sharing|setSharing/);
  assert.doesNotMatch(result, /Share scheduled appointment counts|turn(?:ed)? off/i);
  assert.match(result, /Event details stay private/i);
});

test('Google Calendar is the onboarding step immediately after recording sources', () => {
  const dashboard = fs.readFileSync(path.join(web, 'dashboard.html'), 'utf8');
  const start = dashboard.indexOf('function getStartedCardHtml()');
  const end = dashboard.indexOf('function renderCoachingOverview', start);
  const card = dashboard.slice(start, end);
  const recording = card.indexOf('Connect Zoom or Fathom');
  const calendar = card.indexOf('Connect Google Calendar');
  assert.ok(recording >= 0 && calendar > recording, 'calendar belongs immediately after the recording-source step');
  assert.match(card, /\/calendar\.html/);
});

test('onboarding Calendar uses a status-aware connection control, not an always-unchecked step', () => {
  const dashboard = fs.readFileSync(path.join(web, 'dashboard.html'), 'utf8');
  const start = dashboard.indexOf('  function getStartedCardHtml()');
  const end = dashboard.indexOf('  function renderCoachingOverview', start);
  const code = dashboard.slice(start, end);
  const render = new Function('state', 'gsDismissed', 'isSelf', 'anySourceConnected', 'kbCanManage', 'gradeAllowed', 'gradingHandledByText', code + ';return getStartedCardHtml();');
  const html = render({fathomStatus:{connected:false},zoomStatus:{connected:false},gradingBacklog:{}}, () => false, () => true, () => false, () => false, () => false, () => 'your manager');
  assert.match(html, /id="onboardingCalendarConnection"/);
  assert.match(html, /href="\/calendar\.html"/);
  assert.match(dashboard, /ScoutCalendarAccount\.mount\(document\.getElementById\('onboardingCalendarConnection'\)\)/);
});

test('Account Connect click starts Google directly after showing private read-only use', () => {
  const accountScript = fs.readFileSync(path.join(web, 'js/scout-calendar-account.js'), 'utf8');
  const page = `<!doctype html><html><body><div id="host"></div><script>
    window.__calls=[];window.__navigated=null;
    window.ScoutAuth={authHeader:()=>({Authorization:'Bearer test'})};
    window.fetch=async function(url,options){window.__calls.push({url:url,method:options&&options.method});
      return {ok:true,json:async()=>url.includes('/connect')?{url:'https://accounts.google.com/o/oauth2/v2/auth?state=safe'}:{connected:false}}};
    ${accountScript}
    window.ScoutCalendarAccount.mount(document.getElementById('host'),function(url){window.__navigated=url});
  </script></body></html>`;
  const result = renderComputed(page, `(async()=>{
    await new Promise(resolve=>setTimeout(resolve,30));
    const host=document.getElementById('host');const button=host.querySelector('button');button.click();
    await new Promise(resolve=>setTimeout(resolve,30));
    return {text:host.textContent,privacy:host.querySelector('a[href="/privacy.html"]')!=null,calls:window.__calls,navigated:window.__navigated};
  })()`, { width: 390 });
  assert.match(result.text, /read-only/i);
  assert.match(result.text, /private to you/i);
  assert.equal(result.privacy, true);
  assert.deepEqual(result.calls, [
    { url: '/calendar/status' },
    { url: '/calendar/connect', method: 'POST' },
  ]);
  assert.match(result.navigated, /^https:\/\/accounts\.google\.com\//);
});

test('Account Connect refuses a non-Google redirect returned by the server', () => {
  const accountScript = fs.readFileSync(path.join(web, 'js/scout-calendar-account.js'), 'utf8');
  const page = `<!doctype html><html><body><div id="host"></div><script>
    window.__navigated=null;window.ScoutAuth={authHeader:()=>({Authorization:'Bearer test'})};
    window.fetch=async function(url){return {ok:true,json:async()=>url.includes('/connect')?{url:'https://evil.example/phish'}:{connected:false}}};
    ${accountScript}
    window.ScoutCalendarAccount.mount(document.getElementById('host'),function(url){window.__navigated=url});
  </script></body></html>`;
  const result = renderComputed(page, `(async()=>{
    await new Promise(resolve=>setTimeout(resolve,30));document.querySelector('button').click();
    await new Promise(resolve=>setTimeout(resolve,30));return {text:document.getElementById('host').textContent,navigated:window.__navigated};
  })()`, { width: 390 });
  assert.equal(result.navigated, null);
  assert.match(result.text, /Could not start Google sign-in/);
});

test('a delayed inspection cannot redraw event details after Disconnect', () => {
  const source = fs.readFileSync(path.join(web, 'calendar.html'), 'utf8');
  const script = fs.readFileSync(path.join(web, 'js/scout-calendar.js'), 'utf8');
  const page = source.replace(/<link[^>]+href="\/css\/[^>]+>/g, '')
    .replace('<script src="/js/scout-calendar-health.js?v=calendar-health-20261220"></script>', '<script>' + fs.readFileSync(path.join(web, 'js/scout-calendar-health.js'), 'utf8') + '</script>')
    .replace('<script src="/js/scout-auth.js"></script>', `<script>
      window.__connected=true;window.__release=null;window.ScoutAuth={getSession:()=>({access_token:'test'}),authHeader:()=>({Authorization:'Bearer test'})};
      window.scoutConfirm=async()=>true;
      window.fetch=async function(url,options){
        if(url.includes('/status'))return {ok:true,json:async()=>({configured:true,connected:window.__connected,connect_origin:location.origin})};
        if(options&&options.method==='DELETE'){window.__connected=false;return {ok:true,json:async()=>({ok:true,revoked:true})}};
        if(url.includes('/inspection')){await new Promise(resolve=>{window.__release=resolve});return {ok:true,json:async()=>({event_count:1,from:'2026-09-10',to:'2026-09-16',calendar:{name:'Primary',time_zone:'America/New_York'},events:[{title:'Private old event',status:'confirmed',event_type:'default',start:'2026-09-10T14:00:00.000Z',end:'2026-09-10T15:00:00.000Z',all_day:false,attendees:[],recurring:false}]})}};
        return {ok:true,json:async()=>({})};
      };</script>`)
    .replace('<script src="/js/scout-modal.js"></script>', '')
    .replace('<script src="/js/scout-calendar.js?v=calendar-health-20261220" defer></script>', '<script>'+script+'</script>')
    .replace('</head>', '<style>'+fs.readFileSync(path.join(web, 'css/style.css'),'utf8')+fs.readFileSync(path.join(web, 'css/calendar.css'),'utf8')+'</style></head>');
  const result = renderComputed(page, `(async()=>{
    for(let i=0;i<20&&!window.__release;i++)await new Promise(resolve=>setTimeout(resolve,10));
    document.getElementById('googleDisconnect').click();
    await new Promise(resolve=>setTimeout(resolve,40));
    window.__release();await new Promise(resolve=>setTimeout(resolve,40));
    return document.getElementById('calendarResults').textContent;
  })()`, { width: 390 });
  assert.match(result, /Connect Google Calendar to view scheduled GHL appointments/);
  assert.doesNotMatch(result, /Private old event/);
});
