'use strict';

const test = require('node:test');
const assert = require('node:assert');
const billing = require('../routes/billing');

test('public checkout fixes a single user at one closer and no manager seats', () => {
  const input = billing._publicCheckoutInput({ plan: 'single', email: ' A@Example.com ', first_name: 'A', last_name: 'Closer', closer_seats: 99, manager_seats: 99, backdate: true });
  assert.deepStrictEqual(input, { plan: 'single', email: 'a@example.com', first_name: 'A', last_name: 'Closer', closer_seats: 1, manager_seats: 0, backdate_closer_seats: 1 });
});

test('public team checkout requires at least one manager and one closer', () => {
  assert.throws(() => billing._publicCheckoutInput({ plan: 'team', email: 'a@example.com', first_name: 'A', last_name: 'Manager', closer_seats: 0, manager_seats: 1 }), /at least one manager seat and one closer seat/i);
  const input = billing._publicCheckoutInput({ plan: 'team', email: 'a@example.com', first_name: 'A', last_name: 'Manager', closer_seats: 4, manager_seats: 2, backdate: true });
  assert.strictEqual(input.backdate_closer_seats, 4);
});

test('public checkout adds the one-time backdate price to the initial Checkout invoice', () => {
  const params = billing._buildPublicCheckoutParams({
    email: 'a@example.com',
    closer_seats: 2,
    manager_seats: 1,
    backdate_closer_seats: 2,
  }, {
    closer: 'price_closer',
    manager: 'price_manager',
    backdate: 'price_backdate',
  }, 'checkout-intent-id');

  assert.deepStrictEqual(params.line_items, [
    { price: 'price_closer', quantity: 2 },
    { price: 'price_manager', quantity: 1 },
    { price: 'price_backdate', quantity: 2 },
  ]);
  assert.deepStrictEqual(params.subscription_data, {
    metadata: { billing_scope: 'public_checkout', checkout_intent_id: 'checkout-intent-id' },
  });
});
