const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { requireAuth, requireRole } = require('../middleware/auth');
const { CANONICAL_ORIGIN } = require('../config');
const { buildCompanyCheckoutParams } = require('../lib/company-billing');
const provisionUser = require('../lib/provision-user');
const welcomeEmail = require('../lib/welcome-email');
const { linkTargetsSetPassword } = require('../lib/recovery-link');

var router = express.Router();
var _stripeForTests = null;

// Lazy Stripe init — only loads when a billing route is actually called.
// Prevents crash on startup when STRIPE_SECRET_KEY is not yet configured.
function getStripe() {
  if (_stripeForTests) return _stripeForTests;
  if (!process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET_KEY === 'sk_test_placeholder') {
    throw new Error('Stripe not configured — set STRIPE_SECRET_KEY in Railway Variables.');
  }
  return require('stripe')(process.env.STRIPE_SECRET_KEY);
}

// Lazy Supabase client (service role — can write to subscriptions table).
var _supabase = null;
function getSupabase() {
  if (_supabase) return _supabase;
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Supabase admin not configured — set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Railway Variables.');
  }
  _supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  return _supabase;
}

// Wraps a route handler so a getStripe()/getSupabase() throw turns into 503.
function handleConfigError(err, res) {
  if (err.message && err.message.indexOf('not configured') !== -1) {
    console.error('[billing] Config error:', err.message);
    res.status(503).json({ error: err.message });
    return true;
  }
  return false;
}

// Retired personal checkout path. The current offer is company-admin controlled,
// so this legacy route must fail closed instead of becoming an accidental charge
// path if an obsolete STRIPE_PRICE_ID is ever configured.
router.post('/checkout', requireAuth, function(_req, res) {
  res.status(410).json({ error: 'Personal checkout is retired. Ask a Scout owner to set up company billing.' });
});

function validEmail(value) {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function publicCheckoutInput(body) {
  body = body || {};
  var plan = body.plan === 'team' ? 'team' : body.plan === 'single' ? 'single' : null;
  var email = validEmail(body.email) ? body.email.trim().toLowerCase() : null;
  var firstName = typeof body.first_name === 'string' ? body.first_name.trim().slice(0, 60) : '';
  var lastName = typeof body.last_name === 'string' ? body.last_name.trim().slice(0, 60) : '';
  var closerSeats = Number(body.closer_seats);
  var managerSeats = Number(body.manager_seats);
  var backdate = body.backdate === true;
  if (!plan || !email || !firstName || !lastName) throw new Error('Enter your name, email, and plan.');
  if (!Number.isInteger(closerSeats) || !Number.isInteger(managerSeats)) throw new Error('Seat counts must be whole numbers.');
  if (plan === 'single') {
    closerSeats = 1; managerSeats = 0;
  } else if (closerSeats < 1 || closerSeats > 500 || managerSeats < 1 || managerSeats > 100) {
    throw new Error('Teams need at least one manager seat and one closer seat.');
  }
  return { plan: plan, email: email, first_name: firstName, last_name: lastName,
    closer_seats: closerSeats, manager_seats: managerSeats,
    backdate_closer_seats: backdate ? closerSeats : 0 };
}

function publicPriceIds(env, needsBackdate) {
  if (!env.STRIPE_CLOSER_197_PRICE_ID || !env.STRIPE_MANAGER_497_PRICE_ID) {
    throw new Error('Stripe prices are not configured.');
  }
  if (needsBackdate && !env.STRIPE_BACKDATE_50_PRICE_ID) {
    throw new Error('The backdate add-on is not configured yet.');
  }
  return { closer: env.STRIPE_CLOSER_197_PRICE_ID, manager: env.STRIPE_MANAGER_497_PRICE_ID,
    backdate: env.STRIPE_BACKDATE_50_PRICE_ID };
}

function buildPublicCheckoutParams(draft, prices, checkoutIntentId) {
  var items = [{ price: prices.closer, quantity: draft.closer_seats }];
  if (draft.manager_seats) items.push({ price: prices.manager, quantity: draft.manager_seats });
  // Checkout subscription mode supports one-time Prices in line_items. Stripe puts
  // them on the first invoice only, keeping the $50 backdate fee out of renewals.
  if (draft.backdate_closer_seats) items.push({ price: prices.backdate, quantity: draft.backdate_closer_seats });
  return {
    mode: 'subscription', payment_method_types: ['card'], customer_email: draft.email,
    line_items: items, allow_promotion_codes: false,
    metadata: { billing_scope: 'public_checkout', checkout_intent_id: checkoutIntentId },
    subscription_data: { metadata: { billing_scope: 'public_checkout', checkout_intent_id: checkoutIntentId } },
    success_url: CANONICAL_ORIGIN + '/checkout?success=1',
    cancel_url: CANONICAL_ORIGIN + '/checkout?canceled=1',
  };
}

// Public checkout deliberately receives quantities, never prices or amounts.
// The server maps every amount to the fixed Scout catalog and writes an intent
// before creating Stripe's session so the paid purchase has a durable owner.
router.post('/public/checkout', async function(req, res) {
  try {
    var draft = publicCheckoutInput(req.body);
    var supabase = getSupabase();
    var duplicate = await supabase.auth.admin.listUsers({ perPage: 1000 });
    if (duplicate.error) throw new Error('Could not check account availability.');
    if ((duplicate.data.users || []).some(function(u) { return (u.email || '').toLowerCase() === draft.email; })) {
      return res.status(409).json({ error: 'An account already exists for this email. Please log in instead.' });
    }
    var intent = await supabase.from('checkout_intents').insert(draft).select('id').single();
    if (intent.error) throw new Error('Could not save checkout details: ' + intent.error.message);
    var prices = publicPriceIds(process.env, draft.backdate_closer_seats > 0);
    var params = buildPublicCheckoutParams(draft, prices, intent.data.id);
    var session = await getStripe().checkout.sessions.create(params);
    if (!session || !session.id || !session.url) throw new Error('Stripe did not return a checkout link.');
    var save = await supabase.from('checkout_intents').update({ stripe_checkout_session_id: session.id })
      .eq('id', intent.data.id).select('id').single();
    if (save.error) throw new Error('Could not link the checkout to your order.');
    res.json({ url: session.url });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[billing] public checkout error:', err.message);
    res.status(400).json({ error: err.message || 'Could not start checkout.' });
  }
});

function accountProvisionDeps(admin) {
  return {
    createAuthUser: async function(email, password) { var r = await admin.auth.admin.createUser({ email: email, password: password, email_confirm: true }); return r.error ? { error: r.error.message } : { id: r.data.user.id }; },
    findAuthUserByEmail: async function(email) { var r = await admin.auth.admin.listUsers({ perPage: 1000 }); var u = !r.error && (r.data.users || []).find(function(x) { return (x.email || '').toLowerCase() === email; }); return u ? { id: u.id } : null; },
    profileExists: async function(id) { var r = await admin.from('user_profiles').select('user_id').eq('user_id', id).maybeSingle(); return !r.error && !!r.data; },
    setPassword: async function(id, password) { var r = await admin.auth.admin.updateUserById(id, { password: password }); return r.error ? { error: r.error.message } : {}; },
    insertProfile: async function(id, f) { var r = await admin.from('user_profiles').upsert({ user_id: id, role: f.role, managed_by: f.managed_by, billing_status: 'trial', first_name: f.firstName, last_name: f.lastName }, { onConflict: 'user_id' }); return r.error ? { error: r.error.message } : {}; },
    deleteAuthUser: async function(id) { var r = await admin.auth.admin.deleteUser(id); return r.error ? { error: r.error.message } : {}; },
  };
}

async function sendPaidWelcome(admin, email, firstName) {
  if (!welcomeEmail.isConfigured()) return 'not_configured';
  var link = await admin.auth.admin.generateLink({ type: 'recovery', email: email, options: { redirectTo: CANONICAL_ORIGIN + '/set-password' } });
  if (link.error || !link.data || !link.data.properties || !linkTargetsSetPassword(link.data.properties.action_link)) return 'failed';
  var sent = await welcomeEmail.sendWelcomeEmail({ firstName: firstName, email: email, actionLink: link.data.properties.action_link });
  return sent.sent ? 'invite_sent' : 'failed';
}

async function fulfillPublicCheckout(supabase, stripe, session) {
  var intentId = session.metadata && session.metadata.checkout_intent_id;
  if (!intentId) throw new Error('public checkout is missing its purchase record');
  var intent = await supabase.from('checkout_intents').select('*').eq('id', intentId).maybeSingle();
  if (intent.error || !intent.data) throw new Error('public checkout intent was not found');
  if (intent.data.status === 'fulfilled') return;
  var row = intent.data;
  var password = require('crypto').randomBytes(18).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 20) + 'aA1!';
  var role = row.plan === 'team' ? 'manager' : 'user';
  var provisioned = await provisionUser(accountProvisionDeps(supabase), {
    email: row.email, role: role, managedBy: null, firstName: row.first_name, lastName: row.last_name, password: password,
  });
  if (!provisioned.ok) throw new Error('paid account provision failed: ' + provisioned.error);
  var subscription = await stripe.subscriptions.retrieve(session.subscription);
  if (row.plan === 'team') {
    var company = await supabase.from('company_billing').upsert({
      company_head_id: provisioned.user_id, billing_email: row.email,
      closer_seats: row.closer_seats, manager_seats: row.manager_seats,
      backdate_closer_seats: row.backdate_closer_seats, backdate_assigned_seats: 0,
      provider: 'stripe', status: subscription.status, stripe_customer_id: session.customer,
      stripe_subscription_id: session.subscription, stripe_checkout_session_id: session.id,
      stripe_closer_price_id: process.env.STRIPE_CLOSER_197_PRICE_ID,
      stripe_manager_price_id: process.env.STRIPE_MANAGER_497_PRICE_ID,
      current_period_end: new Date(subscription.current_period_end * 1000).toISOString(), updated_at: new Date().toISOString(),
    }, { onConflict: 'company_head_id' });
    if (company.error) throw new Error('team billing save failed: ' + company.error.message);
  } else {
    var personal = await supabase.from('subscriptions').upsert({ user_id: provisioned.user_id, stripe_customer_id: session.customer, stripe_subscription_id: session.subscription, status: subscription.status, current_period_end: new Date(subscription.current_period_end * 1000).toISOString(), updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
    if (personal.error) throw new Error('single-user subscription save failed: ' + personal.error.message);
    if (row.backdate_closer_seats) {
      var entitlement = await supabase.from('backdate_entitlements').upsert({ user_id: provisioned.user_id, source: 'single_purchase' }, { onConflict: 'user_id' });
      if (entitlement.error) throw new Error('single-user backdate save failed: ' + entitlement.error.message);
    }
  }
  var marked = await supabase.from('checkout_intents').update({ status: 'fulfilled', fulfilled_user_id: provisioned.user_id, fulfilled_at: new Date().toISOString() }).eq('id', row.id);
  if (marked.error) throw new Error('purchase fulfillment save failed: ' + marked.error.message);
  var emailStatus = await sendPaidWelcome(supabase, row.email, row.first_name);
  console.log('[billing] public checkout fulfilled plan=%s user=%s welcome=%s', row.plan, provisioned.user_id, emailStatus);
}

// Owner-created company checkout for the current per-seat offer. The browser cannot send
// a price, coupon, seat count, or customer email here: all of it comes from the
// owner-saved company_billing draft. That keeps both current seat prices under
// owner control and prevents a future pricing-card edit from becoming a charge.
router.post('/admin/companies/:head_id/checkout', requireAuth, requireRole('owner'), async function(req, res) {
  try {
    var supabase = getSupabase();
    var draftResult = await supabase.from('company_billing').select('*')
      .eq('company_head_id', req.params.head_id).maybeSingle();
    if (draftResult.error) throw new Error('company billing lookup failed: ' + draftResult.error.message);
    if (!draftResult.data) return res.status(404).json({ error: 'Save a company billing draft before creating checkout.' });
    if (draftResult.data.status !== 'draft') {
      return res.status(409).json({ error: 'This company already has a checkout or subscription. Save a new draft before creating another checkout link.' });
    }

    var params = buildCompanyCheckoutParams(draftResult.data, process.env, CANONICAL_ORIGIN);
    var session = await getStripe().checkout.sessions.create(params);
    if (!session || !session.id || !session.url) throw new Error('Stripe did not return a checkout link');

    var saved = await supabase.from('company_billing').update({
      status: 'checkout_started',
      stripe_checkout_session_id: session.id,
      stripe_closer_price_id: params.line_items.filter(function (item) { return item.price === process.env.STRIPE_CLOSER_197_PRICE_ID; })[0] ? process.env.STRIPE_CLOSER_197_PRICE_ID : null,
      stripe_manager_price_id: params.line_items.filter(function (item) { return item.price === process.env.STRIPE_MANAGER_497_PRICE_ID; })[0] ? process.env.STRIPE_MANAGER_497_PRICE_ID : null,
      updated_at: new Date().toISOString(),
    }).eq('company_head_id', req.params.head_id).eq('status', 'draft')
      .select('company_head_id').maybeSingle();
    if (saved.error) throw new Error('company checkout state save failed: ' + saved.error.message);
    if (!saved.data) throw new Error('company billing draft changed before checkout state could be saved');

    console.log('[billing] company checkout created: actor=%s head=%s closer_seats=%d manager_seats=%d',
      req.user.id, req.params.head_id,
      draftResult.data.closer_seats, draftResult.data.manager_seats);
    res.json({ url: session.url });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[billing] company checkout error:', err.message);
    res.status(500).json({ error: 'Failed to create company checkout' });
  }
});

// Customer portal — lets users manage/cancel their subscription
router.post('/portal', requireAuth, async function(req, res) {
  try {
    // Look up the Stripe customer ID from our subscriptions table
    var supabase = getSupabase();
    var { data, error } = await supabase
      .from('subscriptions')
      .select('stripe_customer_id')
      .eq('user_id', req.user.id)
      .single();

    if (error || !data) {
      return res.status(404).json({ error: 'No subscription found' });
    }

    var portalSession = await getStripe().billingPortal.sessions.create({
      customer: data.stripe_customer_id,
      return_url: 'scout://billing/portal-return',
    });

    res.json({ url: portalSession.url });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[billing] Portal error:', err.message);
    res.status(500).json({ error: 'Failed to open billing portal' });
  }
});

// Check subscription status for the logged-in user
router.get('/status', requireAuth, async function(req, res) {
  try {
    var supabase = getSupabase();
    var { data, error } = await supabase
      .from('subscriptions')
      .select('status, current_period_end')
      .eq('user_id', req.user.id)
      .single();

    if (error || !data) {
      return res.json({ status: 'none' });
    }

    res.json({ status: data.status, current_period_end: data.current_period_end });
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[billing] Status error:', err.message);
    res.status(500).json({ error: 'Failed to get subscription status' });
  }
});

// Stripe webhook — updates subscription status in Supabase when payments succeed/fail
// Raw body required — handled in index.js before express.json()
router.post('/webhook', async function(req, res) {
  var sig = req.headers['stripe-signature'];
  var event;

  try {
    event = getStripe().webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[billing] Webhook signature failed:', err.message);
    return res.status(400).json({ error: 'Invalid webhook signature' });
  }

  try {
    var supabase = getSupabase();
    switch (event.type) {
      case 'checkout.session.completed': {
        var session = event.data.object;
        if (session.metadata && session.metadata.billing_scope === 'public_checkout') {
          await fulfillPublicCheckout(supabase, getStripe(), session);
          break;
        }
        if (session.metadata && session.metadata.billing_scope === 'company') {
          var companyHeadId = session.metadata.company_head_id;
          if (!companyHeadId) throw new Error('company checkout is missing company_head_id metadata');
          var companySubscription = await getStripe().subscriptions.retrieve(session.subscription);
          var companyUpsert = await supabase.from('company_billing').update({
            provider: 'stripe',
            status: companySubscription.status,
            stripe_customer_id: session.customer,
            stripe_subscription_id: session.subscription,
            stripe_checkout_session_id: session.id,
            current_period_end: new Date(companySubscription.current_period_end * 1000).toISOString(),
            updated_at: new Date().toISOString(),
          }).eq('company_head_id', companyHeadId);
          if (companyUpsert.error) throw new Error('company checkout write failed: ' + companyUpsert.error.message);
          console.log('[billing] Company subscription created for head:', companyHeadId);
          break;
        }

        var userId = session.metadata.user_id;
        var customerId = session.customer;
        var subscriptionId = session.subscription;

        // Get subscription details from Stripe
        var sub = await getStripe().subscriptions.retrieve(subscriptionId);

        await supabase.from('subscriptions').upsert({
          user_id: userId,
          stripe_customer_id: customerId,
          stripe_subscription_id: subscriptionId,
          status: sub.status,
          current_period_end: new Date(sub.current_period_end * 1000).toISOString(),
          updated_at: new Date().toISOString(),
        }, { onConflict: 'user_id' });

        console.log('[billing] Subscription created for user:', userId);
        break;
      }

      case 'customer.subscription.updated': {
        var sub = event.data.object;

        var legacyUpdated = await supabase.from('subscriptions')
          .update({
            status: sub.status,
            current_period_end: new Date(sub.current_period_end * 1000).toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq('stripe_subscription_id', sub.id);
        if (legacyUpdated.error) throw new Error('legacy subscription update failed: ' + legacyUpdated.error.message);

        var companyUpdated = await supabase.from('company_billing')
          .update({
            status: sub.status,
            current_period_end: new Date(sub.current_period_end * 1000).toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq('stripe_subscription_id', sub.id);
        if (companyUpdated.error) throw new Error('company subscription update failed: ' + companyUpdated.error.message);

        console.log('[billing] Subscription updated:', sub.id, sub.status);
        break;
      }

      case 'customer.subscription.deleted': {
        var sub = event.data.object;

        var legacyCanceled = await supabase.from('subscriptions')
          .update({
            status: 'canceled',
            updated_at: new Date().toISOString(),
          })
          .eq('stripe_subscription_id', sub.id);
        if (legacyCanceled.error) throw new Error('legacy subscription cancel failed: ' + legacyCanceled.error.message);

        var companyCanceled = await supabase.from('company_billing')
          .update({
            status: 'canceled',
            updated_at: new Date().toISOString(),
          })
          .eq('stripe_subscription_id', sub.id);
        if (companyCanceled.error) throw new Error('company subscription cancel failed: ' + companyCanceled.error.message);

        console.log('[billing] Subscription canceled:', sub.id);
        break;
      }

      case 'invoice.payment_failed': {
        var invoice = event.data.object;

        var legacyPastDue = await supabase.from('subscriptions')
          .update({
            status: 'past_due',
            updated_at: new Date().toISOString(),
          })
          .eq('stripe_customer_id', invoice.customer);
        if (legacyPastDue.error) throw new Error('legacy invoice update failed: ' + legacyPastDue.error.message);

        var companyPastDue = await supabase.from('company_billing')
          .update({
            status: 'past_due',
            updated_at: new Date().toISOString(),
          })
          .eq('stripe_customer_id', invoice.customer);
        if (companyPastDue.error) throw new Error('company invoice update failed: ' + companyPastDue.error.message);

        console.log('[billing] Payment failed for customer:', invoice.customer);
        break;
      }

      default:
        // Ignore other event types
        break;
    }
  } catch (err) {
    if (handleConfigError(err, res)) return;
    console.error('[billing] Webhook handler error:', err.message);
  }

  res.json({ received: true });
});

module.exports = router;

// Narrow HTTP-test seam. Production still builds both clients from Railway
// variables; tests use a fake signed-in actor and a fake Stripe response, so no
// card, secret, account, or external request is ever involved.
module.exports._setClientsForTests = function (clients) {
  _stripeForTests = clients && clients.stripe ? clients.stripe : null;
  _supabase = clients && clients.supabase ? clients.supabase : null;
};
module.exports._publicCheckoutInput = publicCheckoutInput;
module.exports._buildPublicCheckoutParams = buildPublicCheckoutParams;
