'use strict';

const crypto = require('node:crypto');
const { Op } = require('sequelize');
const {
  sequelize, ProjectKickoff, PaymentLinkRequest, ServicePlan, Opportunity, Organization, StripeCustomerLink,
} = require('../../models');
const { env } = require('../../core/config/env');
const { getStripeAdapter } = require('../../core/integrations/stripe/stripeAdapter');
const { recordAudit } = require('../../core/audit/auditService');
const { SYSTEM_USER_ID } = require('../../core/constants/systemUser');
const { isForward } = require('../../core/crm/pipelineCatalog');
const { isUniqueViolation } = require('../sales/salesCommon');
const { syncKickoff } = require('./kickoffPaymentSync');

/**
 * Stripe-hosted Checkout for a kickoff (ADR 0018), built on the existing
 * payment-request pipeline (ADR 0011): each attempt is a checkout_session
 * PaymentLinkRequest bound to the kickoff's Stripe customer, so the webhook
 * handlers, the SalesPayment ledger and the closing workflow all apply
 * unchanged.
 *
 *  - The price comes from the active service plan (KICKOFF_SERVICE_PLAN_KEY)
 *    and is checked against Stripe's own price record — never from input.
 *  - Clicks are serialized with a short row lock that only reserves the
 *    attempt; Stripe is called outside it. An open session is handed back
 *    instead of creating another. A new one is created only when none is
 *    usable, and only after the old one is confirmed closed at Stripe — a
 *    session paid in another tab means no new session.
 *  - A paid or processing kickoff, or a deal with another open payment
 *    link, never gets a new checkout.
 */

const OPEN = ['created', 'sent'];
// A session this close to expiring is replaced rather than handed out.
const MIN_REMAINING_MS = 2 * 60 * 1000;
// A reserved request older than this never got its session (e.g. a crash).
const CREATING_TIMEOUT_MS = 2 * 60 * 1000;

function invalid(message, statusCode = 422, code = undefined) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function unavailable(reason) {
  // eslint-disable-next-line no-console
  console.error(`[kickoff] checkout unavailable: ${reason}`);
  return invalid('Online payment isn’t available right now. Your project details are saved — please contact us and we’ll get you started.', 503, 'checkout_unavailable');
}

async function activePlan() {
  const plan = await ServicePlan.findOne({ where: { key: env.KICKOFF_SERVICE_PLAN_KEY, isActive: true } });
  if (!plan || plan.priceType !== 'recurring' || plan.billingInterval !== 'month') return null;
  return plan;
}

function priceIdFor(plan, adapter) {
  return plan.stripePriceId || (adapter.mode === 'mock' ? `mock_price_${plan.key}` : null);
}

/** What the page may show about the offer, read from the server's own plan. */
async function publicOffer() {
  const adapter = getStripeAdapter();
  const plan = await activePlan();
  const available = Boolean(env.KICKOFF_SITE_URL && adapter.configured && plan && priceIdFor(plan, adapter));
  return {
    available,
    mode: adapter.mode,
    plan: plan ? {
      name: plan.name, amountCents: plan.amountCents, currency: env.STRIPE_DEFAULT_CURRENCY, interval: plan.billingInterval,
    } : null,
  };
}

/** The plan and its Stripe price, verified to be the same monthly amount. */
async function verifiedPrice() {
  const adapter = getStripeAdapter();
  if (!adapter.configured) throw unavailable('Stripe is not connected');
  if (!env.KICKOFF_SITE_URL) throw unavailable('KICKOFF_SITE_URL is not set');
  const plan = await activePlan();
  if (!plan) throw unavailable(`service plan "${env.KICKOFF_SERVICE_PLAN_KEY}" is missing, inactive, or not monthly`);
  const priceId = priceIdFor(plan, adapter);
  if (!priceId) throw unavailable(`service plan "${plan.key}" is not mapped to a Stripe price`);
  const [price] = await adapter.retrievePrices([priceId]);
  const matches = price.type === 'recurring' && price.interval === 'month' && (!price.intervalCount || price.intervalCount === 1)
    && price.unitAmount === plan.amountCents && price.currency === env.STRIPE_DEFAULT_CURRENCY;
  if (!matches) throw unavailable(`Stripe price ${priceId} does not match service plan "${plan.key}" (${plan.amountCents} ${env.STRIPE_DEFAULT_CURRENCY}/month)`);
  return { plan, price, adapter };
}

async function ensureCustomer(kickoff, adapter) {
  const link = await StripeCustomerLink.findOne({
    where: {
      agencyOrganizationId: kickoff.agencyOrganizationId, organizationId: kickoff.organizationId, stripeMode: adapter.mode, archivedAt: null,
    },
  });
  if (link) return link.stripeCustomerId;
  const organization = await Organization.findByPk(kickoff.organizationId);
  const { contact } = kickoff.answers;
  const customer = await adapter.createCustomer({
    name: String(kickoff.answers.business?.name || organization?.name || contact.name).slice(0, 250),
    email: contact.email,
    phone: contact.phone,
    metadata: { leadzaroOrganizationId: kickoff.organizationId, leadzaroAgencyOrganizationId: kickoff.agencyOrganizationId, leadzaroKickoffId: kickoff.id },
  }, `lz-kickoff-cus-${kickoff.id}-${adapter.mode}`);
  try {
    await StripeCustomerLink.create({
      agencyOrganizationId: kickoff.agencyOrganizationId,
      organizationId: kickoff.organizationId,
      stripeCustomerId: customer.id,
      stripeMode: adapter.mode,
      email: customer.email || null,
      name: customer.name || null,
      linkMethod: 'kickoff',
      linkedByUserId: SYSTEM_USER_ID,
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
  return customer.id;
}

function usable(request) {
  return request && request.kind === 'checkout_session' && OPEN.includes(request.status) && request.stripePaymentLinkUrl
    && request.expiresAt && request.expiresAt.getTime() - Date.now() > MIN_REMAINING_MS;
}

/**
 * Asks Stripe about the kickoff's current checkout (throttled), so a slow
 * or missed webhook doesn't leave the client looking at a stale state. A
 * redirect back from Stripe is never treated as proof of payment — only
 * what Stripe reports here or in a signed webhook is.
 */
async function reconcile(kickoff, { force = false } = {}) {
  if (!['checkout_open', 'processing'].includes(kickoff.paymentStatus)) return;
  if (!force && kickoff.lastReconciledAt && Date.now() - kickoff.lastReconciledAt.getTime() < 15000) return;
  const adapter = getStripeAdapter();
  if (!adapter.configured || adapter.mode === 'mock') return;
  const request = kickoff.paymentLinkRequestId ? await PaymentLinkRequest.findByPk(kickoff.paymentLinkRequestId) : null;
  if (!request?.stripeCheckoutSessionId) return;
  await ProjectKickoff.update({ lastReconciledAt: new Date() }, { where: { id: kickoff.id } });
  // eslint-disable-next-line global-require
  const paymentEvents = require('../sales/paymentEventsService');
  try {
    const session = await adapter.retrieveCheckoutSession(request.stripeCheckoutSessionId);
    if (session.status === 'complete') await paymentEvents.handleCheckoutSession(session, { source: 'reconcile' });
    else if (session.status === 'expired') await paymentEvents.handleCheckoutExpired(session);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[kickoff] reconcile for ${kickoff.id} failed:`, err.message);
  }
  await kickoff.reload();
  await syncKickoff(kickoff);
}

async function moveToAwaitingPayment(opportunityId) {
  const opportunity = await Opportunity.findByPk(opportunityId);
  if (!opportunity || !isForward(opportunity.stage, 'awaiting_payment')) return;
  await opportunity.update({ stage: 'awaiting_payment', stageChangedAt: new Date() });
}

/**
 * Step 1 of starting checkout, under a short row lock on the kickoff: hand
 * back a usable open session, report a click already in progress, or
 * reserve a new request (status `creating`). No Stripe call happens here,
 * so a slow Stripe never holds the lock that webhook updates also need.
 */
async function claim(kickoffId, { plan, price, adapter }) {
  return sequelize.transaction(async (transaction) => {
    const kickoff = await ProjectKickoff.findByPk(kickoffId, { lock: transaction.LOCK.UPDATE, transaction });
    if (['paid', 'processing'].includes(kickoff.paymentStatus)) return { done: { status: kickoff.paymentStatus } };
    const current = kickoff.paymentLinkRequestId ? await PaymentLinkRequest.findByPk(kickoff.paymentLinkRequestId, { transaction }) : null;
    if (usable(current) && current.stripeMode === adapter.mode) return { done: { status: 'redirect', url: current.stripePaymentLinkUrl } };
    if (current?.status === 'creating') {
      if (Date.now() - current.createdAt.getTime() < CREATING_TIMEOUT_MS) return { done: { status: 'busy' } };
      // An attempt that never finished (e.g. a crash mid-request); its session was never handed out.
      await current.update({ status: 'failed', lastError: 'Interrupted before checkout was ready' }, { transaction });
    }

    // Never a second open payment for the same deal — for example a link a
    // salesperson already sent this lead.
    const others = await PaymentLinkRequest.count({
      where: {
        opportunityId: kickoff.opportunityId,
        status: ['created', 'sent', 'processing'],
        replacedByRequestId: null,
        ...(current ? { id: { [Op.ne]: current.id } } : {}),
      },
      transaction,
    });
    if (others) {
      throw invalid('A payment link for this project is already open with our team. Please use that link, or contact us and we’ll sort it out.', 409, 'other_payment_open');
    }

    const opportunity = await Opportunity.findByPk(kickoff.opportunityId, { transaction });
    const request = await PaymentLinkRequest.create({
      opportunityId: kickoff.opportunityId,
      agencyOrganizationId: kickoff.agencyOrganizationId,
      organizationId: kickoff.organizationId,
      servicePlanId: plan.id,
      addOnServicePlanIds: [],
      kind: 'checkout_session',
      status: 'creating',
      stripeMode: adapter.mode,
      currency: price.currency,
      initialAmountCents: price.unitAmount,
      recurringAmountCents: price.unitAmount,
      recurringInterval: 'month',
      lineItems: [{
        priceId: price.id, productId: price.productId, name: plan.name, unitAmount: price.unitAmount, currency: price.currency, interval: 'month', source: 'catalog',
      }],
      offerTitle: plan.name,
      idempotencyKey: `kickoff-${crypto.randomUUID()}`,
      attributedUserId: opportunity?.assignedToUserId || kickoff.invitedByUserId || null,
      createdByUserId: SYSTEM_USER_ID,
    }, { transaction });
    await kickoff.update({ paymentLinkRequestId: request.id, paymentStatus: 'checkout_open' }, { transaction });
    return { kickoff, request, previous: current && OPEN.includes(current.status) ? current : null };
  });
}

/**
 * Closes the previous session before a new one exists, and checks that it
 * really closed: a session the client just paid in another tab is
 * 'complete', and then no new session is created. Returns 'closed',
 * 'completed' or 'open' (Stripe wouldn't close it).
 */
async function closePrevious(previous, adapter) {
  if (!previous?.stripeCheckoutSessionId) return 'closed';
  await adapter.expireCheckoutSession(previous.stripeCheckoutSessionId);
  const session = await adapter.retrieveCheckoutSession(previous.stripeCheckoutSessionId);
  if (session.status === 'expired') return 'closed';
  if (session.status === 'complete') {
    // eslint-disable-next-line global-require
    await require('../sales/paymentEventsService').handleCheckoutSession(session, { source: 'reconcile' });
    return 'completed';
  }
  return 'open';
}

/** Gives a reserved request up and points the kickoff back at what it had before. */
async function release(kickoffId, request, previous, reason) {
  await request.update({ status: 'failed', lastError: String(reason).slice(0, 500) });
  await ProjectKickoff.update({ paymentLinkRequestId: previous?.id || null }, { where: { id: kickoffId, paymentLinkRequestId: request.id } });
}

/**
 * Starts (or resumes) checkout for a kickoff. Returns { status: 'redirect',
 * url }, { status: 'paid' | 'processing' }, or { status: 'busy' } while
 * another click for the same kickoff is still being set up.
 */
async function startCheckout(kickoffRow) {
  if (!kickoffRow.submittedAt || !kickoffRow.opportunityId) throw invalid('Save your project details before paying.', 409);
  await reconcile(kickoffRow, { force: true });
  await syncKickoff(kickoffRow);
  if (['paid', 'processing'].includes(kickoffRow.paymentStatus)) return { status: kickoffRow.paymentStatus };

  const verified = await verifiedPrice();
  const { adapter } = verified;
  const claimed = await claim(kickoffRow.id, verified);
  if (claimed.done) return { ...claimed.done, mode: adapter.mode };

  // Step 2: Stripe, with no transaction or lock held.
  const { kickoff, request, previous } = claimed;
  let created;
  try {
    const closed = await closePrevious(previous, adapter);
    if (closed !== 'closed') {
      await release(kickoff.id, request, previous, closed === 'completed' ? 'The previous checkout was completed' : 'The previous checkout could not be closed');
      await kickoffRow.reload();
      await syncKickoff(kickoffRow);
      if (closed === 'completed') return { status: kickoffRow.paymentStatus === 'paid' ? 'paid' : 'processing', mode: adapter.mode };
      return { status: 'redirect', url: previous.stripePaymentLinkUrl, mode: adapter.mode };
    }
    // Stripe confirmed it closed; record that now so a later failure never hands it out again.
    if (previous) await previous.update({ status: 'expired' });
    const customerId = await ensureCustomer(kickoff, adapter);
    created = await adapter.createCheckoutSession({
      customerId,
      lineItems: [{ priceId: verified.price.id, quantity: 1 }],
      recurring: true,
      metadata: {
        leadzaroPaymentRequestId: request.id,
        leadzaroOpportunityId: kickoff.opportunityId,
        leadzaroAgencyOrganizationId: kickoff.agencyOrganizationId,
        leadzaroOrganizationId: kickoff.organizationId,
        leadzaroKickoffId: kickoff.id,
      },
      expiresAt: new Date(Date.now() + env.STRIPE_CHECKOUT_EXPIRY_HOURS * 3600 * 1000 - 60 * 1000),
      successUrl: `${env.KICKOFF_SITE_URL}/get-started/confirmation/?ref=${kickoff.id}`,
      cancelUrl: `${env.KICKOFF_SITE_URL}/get-started/?ref=${kickoff.id}&checkout=cancelled`,
      idempotencyKey: `lz-plr-${request.id}`,
    });
    // Step 3: record it. The request row existed before Stripe was called,
    // so the session's metadata always points at a real request.
    await request.update({
      status: 'created', stripeCustomerId: customerId, stripeCheckoutSessionId: created.id, stripePaymentLinkUrl: created.url, expiresAt: created.expiresAt,
    });
    if (previous) await previous.update({ status: 'replaced', replacedByRequestId: request.id });
    await ProjectKickoff.update({ stripeCustomerId: customerId }, { where: { id: kickoff.id } });
  } catch (err) {
    await release(kickoff.id, request, previous, err.message);
    await kickoffRow.reload();
    await syncKickoff(kickoffRow);
    throw err;
  }

  await moveToAwaitingPayment(kickoff.opportunityId);
  await recordAudit({
    organizationId: kickoff.agencyOrganizationId,
    actorUserId: SYSTEM_USER_ID,
    action: 'payment_request.created',
    targetType: 'Opportunity',
    targetId: kickoff.opportunityId,
    metadata: { paymentRequestId: request.id, kind: 'checkout_session', source: 'kickoff', mode: adapter.mode },
  });
  await kickoffRow.reload();
  return { status: 'redirect', url: created.url, mode: adapter.mode };
}

/**
 * Development only (STRIPE_PROVIDER=mock, never production): pushes a
 * synthetic checkout event through the real webhook pipeline, so the whole
 * kickoff can be tried end to end without a Stripe account.
 */
async function simulate(kickoff, outcome) {
  const adapter = getStripeAdapter();
  if (adapter.mode !== 'mock' || env.IS_PRODUCTION) throw invalid('Simulated payments are only available in development mock mode.', 403);
  const request = kickoff.paymentLinkRequestId ? await PaymentLinkRequest.findByPk(kickoff.paymentLinkRequestId) : null;
  if (!request || !['created', 'sent', 'processing'].includes(request.status)) throw invalid('Start checkout first.', 409);
  // eslint-disable-next-line global-require
  const { processWebhook } = require('../billing/webhookService');
  const event = adapter.buildCheckoutCompletedEvent({
    opportunityId: request.opportunityId,
    agencyOrganizationId: request.agencyOrganizationId,
    paymentRequestId: request.id,
    stripeCustomerId: request.stripeCustomerId,
    stripeCheckoutSessionId: request.stripeCheckoutSessionId,
    amountTotal: request.initialAmountCents,
    currency: request.currency,
    mode: 'subscription',
    paymentStatus: outcome === 'processing' ? 'unpaid' : 'paid',
  });
  const result = await processWebhook(Buffer.from(JSON.stringify(event)), null);
  await kickoff.reload();
  await syncKickoff(kickoff);
  return { webhook: result };
}

module.exports = {
  startCheckout, reconcile, simulate, publicOffer, verifiedPrice,
};
