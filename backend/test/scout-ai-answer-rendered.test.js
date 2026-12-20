'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('long answers and evidence expand with keyboard on narrow and desktop screens', () => {
  const electron = path.join(__dirname, '../../node_modules/.bin/electron');
  assert.ok(fs.existsSync(electron), 'existing Electron is required');
  let html = fs.readFileSync(path.join(__dirname, '../web/scout-ai.html'), 'utf8')
    .replace(/<link[^>]*>/g, '').replace(/<script src=[^>]*><\/script>/g, '')
    .replace(/<img[^>]*>/g, '')
    .replace("checkAccess().catch(function () { window.location.replace('/login'); });", 'window.fixtureRender = render; window.fixtureChoices = renderFollowUpChoices;');
  assert.match(html, /window\.fixtureRender = render/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-ai-render-'));
  try {
    const page = path.join(dir, 'page.html');
    const runner = path.join(dir, 'runner.js');
    fs.writeFileSync(page, html);
    fs.writeFileSync(runner, `const {app,BrowserWindow,session}=require('electron');
app.whenReady().then(async()=>{session.defaultSession.webRequest.onBeforeRequest((d,cb)=>cb({cancel:!d.url.startsWith('file:')&&!d.url.startsWith('data:')}));
 const w=new BrowserWindow({show:false,width:Number(process.argv[3]),height:900,webPreferences:{offscreen:true}});
 try {await w.loadFile(process.argv[2]);
 const first=await w.webContents.executeJavaScript(\`(()=>{window.fixtureAnswer='Synthetic detail. '.repeat(100)+'Important caveat: outcomes are incomplete.'; fixtureRender({status:'answered',answer:fixtureAnswer,evidence:{kind:'stage_examples',window:{from:'2026-01-01T00:00:00Z',to:'2026-01-07T00:00:00Z'},examples:[{call_id:'synthetic',recording_url:'https://example.invalid/recording',timestamp_seconds:45,prospect_name:'Synthetic'}]}}); const a=document.querySelector('.answer'),d=document.querySelector('.answer-full'),e=document.querySelector('.answer-evidence');d.querySelector('summary').focus();return {height:Math.round(a.getBoundingClientRect().height),notice:a.innerText,closed:!d.open,evidenceClosed:!e.open,overflow:document.documentElement.scrollWidth>innerWidth};})()\`);
 w.webContents.sendInputEvent({type:'keyDown',keyCode:'Space'}); w.webContents.sendInputEvent({type:'keyUp',keyCode:'Space'}); await new Promise(r=>setTimeout(r,50));
 const second=await w.webContents.executeJavaScript(\`(()=>{const d=document.querySelector('.answer-full'),e=document.querySelector('.answer-evidence'); const out={opened:d.open,full:d.querySelector('.answer-text').textContent===fixtureAnswer,caveat:d.innerText.includes('Important caveat'),scope:document.querySelector('.answer').innerText.includes('2026-01-01')};e.querySelector('summary').focus();return out})()\`);
 w.webContents.sendInputEvent({type:'keyDown',keyCode:'Space'}); w.webContents.sendInputEvent({type:'keyUp',keyCode:'Space'}); await new Promise(r=>setTimeout(r,50));
 const third=await w.webContents.executeJavaScript(\`(()=>{const e=document.querySelector('.answer-evidence');window.fetch=async(_url,opts)=>{window.captured=JSON.parse(opts.body);return {ok:true,json:async()=>({status:'unsupported',answer:'Synthetic response'})}};fixtureChoices({type:'confirm_team_week',token:'a'.repeat(64)});document.querySelector('#question').value='Edited draft';document.querySelector('[data-week-token]').focus();return {opened:e.open,link:!!e.querySelector('a[href="https://example.invalid/recording?t=45"]'),review:!!e.querySelector('a[href*="#call/synthetic"]')};})()\`);
 w.webContents.sendInputEvent({type:'keyDown',keyCode:'Space'}); w.webContents.sendInputEvent({type:'keyUp',keyCode:'Space'}); await new Promise(r=>setTimeout(r,50));
 const edited=await w.webContents.executeJavaScript(\`(()=>{const out={submitted:!!window.captured,notice:document.querySelector('#result').innerText.includes('Clear your draft')};document.querySelector('#question').value='';document.querySelector('[data-week-token]').focus();return out})()\`);
 w.webContents.sendInputEvent({type:'keyDown',keyCode:'Space'}); w.webContents.sendInputEvent({type:'keyUp',keyCode:'Space'}); await new Promise(r=>setTimeout(r,50));
 const fourth=await w.webContents.executeJavaScript(\`(()=>({question:window.captured?.question,type:window.captured?.follow_up_context?.type,token:window.captured?.follow_up_context?.token}))()\`);
 console.log('@@RESULT@@'+JSON.stringify({first,second,third,edited,fourth}));app.exit(0);}catch(e){console.error(e.stack);app.exit(2)}});`);
    for (const width of [390, 1280]) {
      const run = spawnSync(electron, [runner, page, String(width)], { encoding: 'utf8', timeout: 30000 });
      const resultLine = String(run.stdout).split('\n').find(line => line.startsWith('@@RESULT@@'));
      assert.ok(resultLine, run.stderr);
      const result = JSON.parse(resultLine.slice(10));
      assert.ok(result.first.height < 300, `default height ${result.first.height} at ${width}`);
      assert.match(result.first.notice, /Answer shortened/);
      assert.match(result.first.notice, /2026-01-01T00:00:00Z/);
      assert.match(result.first.notice, /important scope and limitations/);
      assert.equal(result.first.closed, true);
      assert.equal(result.first.evidenceClosed, true);
      assert.equal(result.first.overflow, false);
      assert.deepEqual(result.second, { opened: true, full: true, caveat: true, scope: true });
      assert.deepEqual(result.third, { opened: true, link: true, review: true });
      assert.deepEqual(result.edited, { submitted:false, notice:true });
      assert.deepEqual(result.fourth, { question:'Confirm weekly team totals', type:'confirm_team_week', token:'a'.repeat(64) });
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
