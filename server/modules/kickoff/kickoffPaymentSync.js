'use strict';

const { Op } = require('sequelize');
const {
  ProjectKickoff, PaymentLinkRequest, SalesPayment, Opportunity,
} = require('../../models');
const { recordAudit } = require('../../core/audit/auditService');
const { SYSTEM_USER_ID } = require('../../core/constants/systemUser');
const { issueToken } = require('./kickoffAccess');
const { listStored } = require('./kickoffAssetService');
const notifications = require('./kickoffNotifications');

/**
 * Keeps a kickoff's payment status in line with the payment facts the
 * existing Stripe pipeline records (ADR 0011/0018). The status is derived,
 * never pushed: a confirmed initial SalesPayment means paid; otherwise the
 * kickoff's current checkout request decides. Deriving makes duplicate,
 * out-of-order or missed webhooks harmless — any later sync (webhook,
 * reconcile, the client's page, the team's view) reaches the same answer.
 *
 * A kickoff never goes back from paid. Notices are claimed with a
 * conditional update before sending, so retries can't send them twice.
 */

const OPEN_REQUEST = ['creating', 'created', 'sent'];

async function derive(kickoff) {
  if (!kickoff.opportunityId) return { status: 'not_started' };
  const payment = await SalesPayment.findOne({
    where: { opportunityId: kickoff.opportunityId, kind: 'initial' },
    order: [['paidAt', 'ASC']],
  });
  if (payment) return { status: 'paid', paidAt: payment.paidAt, payment };
  const request = kickoff.paymentLinkRequestId ? await PaymentLinkRequest.findByPk(kickoff.paymentLinkRequestId) : null;
  if (!request) return { status: 'not_started' };
  if (request.status === 'processing') return { status: 'processing' };
  if (request.status === 'failed') return { status: 'failed' };
  if (OPEN_REQUEST.includes(request.status) && (!request.expiresAt || request.expiresAt > new Date())) return { status: 'checkout_open' };
  return { status: 'not_started' };
}

/**
 * Self-serve kickoffs have no salesperson to submit the sale, so a paid
 * one goes to the approvals queue itself (ADR 0016's approval still
 * decides — this only puts it in front of an approver).
 */
async function submitForApproval(kickoff) {
  const opportunity = kickoff.opportunityId ? await Opportunity.findByPk(kickoff.opportunityId) : null;
  if (!opportunity || opportunity.closingStatus || opportunity.assignedToUserId || opportunity.stage === 'won') return false;
  const [count] = await Opportunity.update({
    closingStatus: 'submitted',
    closingSubmittedAt: new Date(),
    closingSubmittedByUserId: SYSTEM_USER_ID,
    closingNote: 'Paid online through the project kickoff. Review the client’s intake on the lead before approving.',
  }, { where: { id: opportunity.id, closingStatus: null } });
  if (count) {
    await recordAudit({
      organizationId: kickoff.agencyOrganizationId, actorUserId: SYSTEM_USER_ID, action: 'sales.closing_submitted', targetType: 'Opportunity', targetId: opportunity.id, metadata: { paymentConfirmed: true, source: 'kickoff' },
    });
  }
  return count > 0;
}

/** Sends whichever paid-kickoff notices haven't been sent yet. Safe to call repeatedly. */
async function deliverNotices(kickoff, { payment = null, autoSubmitted = false } = {}) {
  if (kickoff.paymentStatus !== 'paid') return;
  const assets = await listStored(kickoff.id);

  if (!kickoff.internalNotifiedAt) {
    const [claimed] = await ProjectKickoff.update({ internalNotifiedAt: new Date() }, { where: { id: kickoff.id, internalNotifiedAt: null } });
    if (claimed) await notifications.notifyTeamOfPaidKickoff({ kickoff, assets, autoSubmitted });
  }

  if (!kickoff.clientConfirmationSentAt) {
    const [claimed] = await ProjectKickoff.update({ clientConfirmationSentAt: new Date() }, { where: { id: kickoff.id, clientConfirmationSentAt: null } });
    if (claimed) {
      let result;
      try {
        const facts = payment || await SalesPayment.findOne({ where: { opportunityId: kickoff.opportunityId, kind: 'initial' } });
        const { token, expiresAt } = await issueToken(kickoff.id, 'email');
        result = await notifications.sendClientConfirmation({
          kickoff, assets, payment: facts, accessLink: notifications.siteLink(`/get-started/confirmation/?access=${token}`), accessExpiresAt: expiresAt,
        });
      } catch (err) {
        result = { delivered: false, provider: 'error', error: err.message };
      }
      // A real send that failed is released for the next sync to retry.
      // The console adapter (development) never "delivers", so it is not retried.
      if (!result.delivered && result.provider !== 'console' && result.provider !== 'none') {
        // eslint-disable-next-line no-console
        console.error(`[kickoff] confirmation email for ${kickoff.id} not sent:`, result.error);
        await ProjectKickoff.update({ clientConfirmationSentAt: null }, { where: { id: kickoff.id } });
      }
    }
  }
}

async function syncKickoff(kickoff) {
  const derived = await derive(kickoff);
  if (derived.status === 'paid') {
    const fields = { paymentStatus: 'paid', paidAt: derived.paidAt };
    if (kickoff.workStatus === 'intake') Object.assign(fields, { workStatus: 'ready_for_review', workStatusChangedAt: new Date() });
    const [changed] = await ProjectKickoff.update(fields, { where: { id: kickoff.id, paymentStatus: { [Op.ne]: 'paid' } } });
    await kickoff.reload();
    let autoSubmitted = false;
    if (changed) {
      autoSubmitted = await submitForApproval(kickoff);
      await recordAudit({
        organizationId: kickoff.agencyOrganizationId, actorUserId: SYSTEM_USER_ID, action: 'kickoff.paid', targetType: 'ProjectKickoff', targetId: kickoff.id, metadata: { opportunityId: kickoff.opportunityId },
      });
    }
    await deliverNotices(kickoff, { payment: derived.payment, autoSubmitted });
    return kickoff;
  }
  if (kickoff.paymentStatus !== 'paid' && derived.status !== kickoff.paymentStatus) {
    await ProjectKickoff.update({ paymentStatus: derived.status }, { where: { id: kickoff.id, paymentStatus: { [Op.ne]: 'paid' } } });
    await kickoff.reload();
  }
  return kickoff;
}

/** Hook for the payment pipeline. Never throws: the payment itself is already recorded. */
async function syncForOpportunity(opportunityId) {
  if (!opportunityId) return null;
  try {
    const kickoff = await ProjectKickoff.findOne({ where: { opportunityId } });
    if (!kickoff) return null;
    return await syncKickoff(kickoff);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[kickoff] payment sync for opportunity ${opportunityId} failed:`, err.message);
    return null;
  }
}

module.exports = { syncKickoff, syncForOpportunity, derive };
