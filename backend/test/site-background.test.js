'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const web = path.join(__dirname, '..', 'web');
const background = fs.readFileSync(path.join(web, 'css', 'site-background.css'), 'utf8');
const pages = fs.readdirSync(web).filter((file) => file.endsWith('.html'));

test('every public page uses the shared Scout background', () => {
  assert.ok(pages.length > 0, 'the page list must not be empty');
  for (const page of pages) {
    const html = fs.readFileSync(path.join(web, page), 'utf8');
    assert.match(html, /<link rel="stylesheet" href="\/css\/site-background\.css">/,
      page + ' must load the shared background');
  }
});

test('shared ground is fixed, covers the viewport, and removes retired decorations', () => {
  assert.match(background, /--scout-site-background:/);
  assert.match(background, /background-attachment:\s*fixed/);
  assert.match(background, /background-size:\s*cover/);
  assert.match(background, /body\[data-view\]::before[\s\S]*display:\s*none\s*!important/);
  assert.match(background, /\.observatory-hud[\s\S]*display:\s*none\s*!important/);
});

test('the dashboard starts with the spinner only', () => {
  const dashboard = fs.readFileSync(path.join(web, 'dashboard.html'), 'utf8');
  assert.match(dashboard, /<div id="content"><div class="load-state" role="status" aria-label="Loading"><div class="spinner" aria-hidden="true"><\/div><\/div><\/div>/);
  assert.doesNotMatch(dashboard, /Loading your dashboard/);
});
