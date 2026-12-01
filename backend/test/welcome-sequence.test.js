'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'web', 'dashboard.html'), 'utf8');
const LOGIN = fs.readFileSync(path.join(__dirname, '..', 'web', 'login.html'), 'utf8');
const LIVE = HTML.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');

test('fresh-login marker is still set only after a password submission', () => {
  const at = LOGIN.indexOf("sessionStorage.setItem('scout_welcome_v1'");
  assert.ok(at > 0, 'fresh-login marker is missing');
  assert.ok(LOGIN.lastIndexOf('async function handleSubmit', at) > LOGIN.lastIndexOf('async function checkExistingSession', at));
});

test('the marker is read and cleared before the loading spinner mounts', () => {
  const at = LIVE.indexOf('function playWelcomeIfFresh');
  const body = LIVE.slice(at, LIVE.indexOf('document.body.appendChild', at));
  assert.ok(body.indexOf('getItem(WELCOME_KEY)') >= 0);
  assert.ok(body.indexOf('removeItem(WELCOME_KEY)') > body.indexOf('getItem(WELCOME_KEY)'));
});

test('fresh login shows only a labelled spinner, not the retired ceremony', () => {
  const at = LIVE.indexOf('function welcomeOverlayHtml');
  const renderer = LIVE.slice(at, LIVE.indexOf('function welcomeDismiss', at));
  assert.match(renderer, /role="status" aria-label="Loading"/);
  assert.match(renderer, /class="spinner" aria-hidden="true"/);
  ['wel-hud', 'wel-reactor', 'wel-takeover', 'SCOUT SYSTEMS LOADED'].forEach((part) => assert.ok(!renderer.includes(part), part + ' must stay retired'));
});

test('the simple spinner is brief and still has a failsafe', () => {
  const configStart = LIVE.indexOf('WELCOME_TIMING = {');
  const config = LIVE.slice(configStart, LIVE.indexOf('};', configStart));
  const timing = (key) => Number(config.match(new RegExp(key + ':\\s*(\\d+)'))[1]);
  assert.ok(timing('hold') <= 500, 'the short spinner must not become a ceremony');
  assert.ok(timing('watchdog') > timing('hold') + timing('swipe'));
  assert.match(LIVE, /var runFor = reduced \? 0 : T\.hold/);
});
