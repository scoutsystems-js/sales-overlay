'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const checkoutPage = fs.readFileSync(path.join(__dirname, '../web/checkout.html'), 'utf8');

test('successful payment replaces checkout with clear account setup instructions', () => {
  assert.match(checkoutPage, /id="checkoutSuccess"/);
  assert.match(checkoutPage, /Check your email to set your password/);
  assert.match(checkoutPage, /form\.hidden=true/);
  assert.match(checkoutPage, /checkoutSuccess\.hidden=false/);
  assert.match(checkoutPage, /href="\/login"/);
});
