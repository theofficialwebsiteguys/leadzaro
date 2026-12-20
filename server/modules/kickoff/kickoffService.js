'use strict';

const crypto = require('node:crypto');
const { Op } = require('sequelize');
const {
  sequelize, ProjectKickoff, Organization, Opportunity, Contact, PaymentLinkRequest, User,
} = require('../../models');
const { env } = require('../../core/config/env');
const { recordAudit } = require('../../core/audit/auditService');
const { getDefaultAgencyOrganization } = require('../../core/crm/defaultAgency');
const { slugify } = require('../../core/crm/slugify');
const { generateRawToken, hashToken } = require('../../core/security/tokens');
const {
  normalizeAnswers, mergeFollowUp, outstandingItems, requestedExtras, summaryLines, LABELS,
} = require('./kickoffIntake');
const { issueToken } = require('./kickoffAccess');
const assets = require('./kickoffAssetService');
const checkout = require('./kickoffCheckoutService');
const { syncKickoff } = require('./kickoffPaymentSync');
const notifications = require('./kickoffNotifications');

/**
 * The online project kickoff (ADR 0018). A lead submits the intake, which
 * creates (or, for a personalized invitation, fills in) the prospect
 * business, its contact and an opportunity in the normal sales pipeline,
 * plus the kickoff record holding their answers. From then on the client
 * reaches only their own kickoff through an access token; the team reaches
 * it through the opportunity, with the usual permission checks.
 */

function invalid(message, statusCode = 422, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

function fieldErrors(errors) {
  return invalid('Some answers need a second look.', 422, { code: 'invalid_answers', fields: errors });
}

// The browser's random key for one submission (a UUID). A lost response can
// be retried with it, so it is treated like a credential: stored only as a
// hash, honored for a short while, and only with the same contact email.
const SUBMISSION_KEY = /^[A-Za-z0-9-]{32,100}$/;
const RETRY_WINDOW_MS = 60 * 60 * 1000;

async function checkoutState(kickoff) {
  const request = kickoff.paymentLinkRequestId ? await PaymentLinkRequest.findByPk(kickoff.paymentLinkRequestId) : null;
  const open = Boolean(request && ['created', 'sent'].includes(request.status) && request.expiresAt && request.expiresAt > new Date());
  return { open, expiresAt: open ? request.expiresAt : null, amountCents: request?.initialAmountCents || null };
}

/** Everything the client's own page shows. Never includes anything about other kickoffs or internal notes. */
async function clientView(kickoff, access = null) {
  const stored = await assets.listStored(kickoff.id);
  const offer = await checkout.publicOffer();
  return {
    id: kickoff.id,
    conversationCompleted: kickoff.conversationCompleted,
    submittedAt: kickoff.submittedAt,
    answers: kickoff.answers,
    paymentStatus: kickoff.paymentStatus,
    workStatus: kickoff.workStatus,
    paidAt: kickoff.paidAt,
    checkout: await checkoutState(kickoff),
    assets: stored.map(assets.present),
    outstanding: outstandingItems(kickoff.answers, stored),
    requestedExtras: requestedExtras(kickoff.answers),
    offer,
    accessExpiresAt: access?.expiresAt || null,
  };
}

async function upsertContact(organizationId, agencyOrganizationId, contact, previousEmail, transaction) {
  const existing = await Contact.findOne({
    where: { organizationId, email: [contact.email, previousEmail].filter(Boolean), deletedAt: null },
    transaction,
  });
  if (existing) {
    await existing.update({ name: contact.name, email: contact.email, phone: contact.phone }, { transaction });
    return existing;
  }
  const hasPrimary = await Contact.count({ where: { organizationId, isPrimary: true, deletedAt: null }, transaction });
  return Contact.create({
    organizationId, agencyOrganizationId, name: contact.name, email: contact.email, phone: contact.phone, source: 'kickoff_form', isPrimary: !hasPrimary,
  }, { transaction });
}

async function createFromIntake(answers, submissionKey) {
  const agency = await getDefaultAgencyOrganization();
  return sequelize.transaction(async (transaction) => {
    const orgId = crypto.randomUUID();
    const organization = await Organization.create({
      id: orgId,
      name: answers.business.name,
      slug: `prospect-${slugify(answers.business.name)}-${orgId.slice(0, 8)}`,
      type: 'prospect',
      status: 'active',
      managingAgencyOrganizationId: agency.id,
      website: answers.existingWebsite.url || null,
    }, { transaction });
    const opportunity = await Opportunity.create({
      organizationId: organization.id,
      agencyOrganizationId: agency.id,
      sourceLeadId: null,
      stage: 'new',
      title: 'Website project (online kickoff)',
      assignedToUserId: null,
    }, { transaction });
    const contact = await upsertContact(organization.id, agency.id, answers.contact, null, transaction);
    await opportunity.update({ primaryContactId: contact.id }, { transaction });
    const kickoff = await ProjectKickoff.create({
      agencyOrganizationId: agency.id,
      organizationId: organization.id,
      opportunityId: opportunity.id,
      submissionKey,
      answers,
      submittedAt: new Date(),
      lastClientUpdateAt: new Date(),
    }, { transaction });
    const access = await issueToken(kickoff.id, 'intake', { transaction });
    return { kickoff, access };
  });
}

async function acceptInvitation(rawInvite, answers, submissionKey) {
  return sequelize.transaction(async (transaction) => {
    const kickoff = await ProjectKickoff.findOne({
      where: { invitationTokenHash: hashToken(String(rawInvite)) }, lock: transaction.LOCK.UPDATE, transaction,
    });
    if (!kickoff || !kickoff.invitationExpiresAt || kickoff.invitationExpiresAt < new Date()) {
      throw invalid('This invitation link has expired. Ask us for a new one, or start without it.', 410, { code: 'invitation_expired' });
    }
    if (kickoff.invitationAcceptedAt) {
      throw invalid('This invitation was already used. Use your secure link, or request a new one with your email address.', 409, { code: 'invitation_used' });
    }
    const organization = await Organization.findByPk(kickoff.organizationId, { transaction });
    if (organization?.type === 'prospect') await organization.update({ name: answers.business.name, website: organization.website || answers.existingWebsite.url || null }, { transaction });
    await upsertContact(kickoff.organizationId, kickoff.agencyOrganizationId, answers.contact, null, transaction);
    await kickoff.update({
      answers, submissionKey, submittedAt: new Date(), lastClientUpdateAt: new Date(), invitationAcceptedAt: new Date(),
    }, { transaction });
    const access = await issueToken(kickoff.id, 'intake', { transaction });
    return { kickoff, access };
  });
}

/** Public: submits the intake and returns the client's access token (shown once). */
async function start({
  submissionKey, answers: raw, inviteToken, honeypot,
}) {
  // A filled honeypot is a bot: nothing is stored, and no token is issued.
  if (honeypot) return { ignored: true };
  const key = String(submissionKey || '').trim();
  if (!SUBMISSION_KEY.test(key)) throw invalid('Something went wrong saving the form — reload the page and try again.');

  const keyHash = hashToken(key);
  const existing = await ProjectKickoff.findOne({ where: { submissionKey: keyHash } });
  if (existing) {
    const sameEmail = String(raw?.contact?.email || '').trim().toLowerCase() === existing.answers?.contact?.email;
    const fresh = existing.submittedAt && Date.now() - existing.submittedAt.getTime() <= RETRY_WINDOW_MS;
    if (!sameEmail || !fresh || existing.paymentStatus === 'paid') {
      throw invalid('This form was already submitted. Use your secure link, or request a new one with your email address.', 409, { code: 'already_submitted' });
    }
    const access = await issueToken(existing.id, 'intake');
    return { kickoff: await clientView(existing, access), token: access.token, expiresAt: access.expiresAt };
  }

  const { answers, errors } = normalizeAnswers(raw);
  if (Object.keys(errors).length) throw fieldErrors(errors);
  const { kickoff, access } = inviteToken ? await acceptInvitation(inviteToken, answers, keyHash) : await createFromIntake(answers, keyHash);
  await recordAudit({
    organizationId: kickoff.agencyOrganizationId, actorUserId: null, action: 'kickoff.submitted', targetType: 'ProjectKickoff', targetId: kickoff.id, metadata: { opportunityId: kickoff.opportunityId, invited: Boolean(inviteToken) },
  });
  return { kickoff: await clientView(kickoff, access), token: access.token, expiresAt: access.expiresAt };
}

/** Public: the client's current view, refreshed from Stripe when a payment is in flight. */
async function getForClient(kickoff, access) {
  await checkout.reconcile(kickoff);
  await syncKickoff(kickoff);
  return clientView(kickoff, access);
}

/** Public: edit the intake before paying. After payment the essentials are fixed; see addDetails. */
async function update(kickoff, access, raw) {
  await syncKickoff(kickoff);
  if (['paid', 'processing'].includes(kickoff.paymentStatus)) {
    throw invalid('Your payment is in, so these details are now with our team. To change your business or contact details, reply to your confirmation email.', 409, { code: 'locked' });
  }
  const { answers, errors } = normalizeAnswers(raw);
  if (Object.keys(errors).length) throw fieldErrors(errors);
  const previousEmail = kickoff.answers?.contact?.email;
  await sequelize.transaction(async (transaction) => {
    const organization = await Organization.findByPk(kickoff.organizationId, { transaction });
    if (organization?.type === 'prospect') await organization.update({ name: answers.business.name, website: answers.existingWebsite.url || organization.website || null }, { transaction });
    await upsertContact(kickoff.organizationId, kickoff.agencyOrganizationId, answers.contact, previousEmail, transaction);
    await kickoff.update({ answers, lastClientUpdateAt: new Date() }, { transaction });
  });
  return clientView(kickoff, access);
}

/** Public: add or change optional details at any time, including after payment. */
async function addDetails(kickoff, access, raw) {
  const { answers, errors } = mergeFollowUp(kickoff.answers, raw);
  if (Object.keys(errors).length) throw fieldErrors(errors);
  await kickoff.update({ answers, lastClientUpdateAt: new Date() });
  return clientView(kickoff, access);
}

/** Public: a new access link by email. The response never says whether the email matched. */
async function recover(email) {
  const address = String(email || '').trim().toLowerCase();
  if (!address || address.length > 254 || !address.includes('@')) throw invalid('Enter the email address you used for your project.');
  const kickoff = await ProjectKickoff.findOne({
    where: { submittedAt: { [Op.ne]: null }, answers: { contact: { email: address } } },
    order: [['createdAt', 'DESC']],
  });
  if (kickoff) {
    const { token, expiresAt } = await issueToken(kickoff.id, 'recovery');
    await notifications.sendAccessLink({ kickoff, accessLink: notifications.siteLink(`/get-started/confirmation/?access=${token}`), accessExpiresAt: expiresAt });
    await recordAudit({
      organizationId: kickoff.agencyOrganizationId, actorUserId: null, action: 'kickoff.access_link_sent', targetType: 'ProjectKickoff', targetId: kickoff.id,
    });
  }
  return { sent: true };
}

/** Public: what a personalized invitation pre-fills. Only the invited person has the link. */
async function invitationPreview(rawInvite) {
  if (typeof rawInvite !== 'string' || !/^[a-f0-9]{64}$/.test(rawInvite)) throw invalid('This invitation link isn’t valid.', 404, { code: 'invitation_invalid' });
  const kickoff = await ProjectKickoff.findOne({ where: { invitationTokenHash: hashToken(rawInvite) } });
  if (!kickoff) throw invalid('This invitation link isn’t valid.', 404, { code: 'invitation_invalid' });
  if (kickoff.invitationAcceptedAt) throw invalid('This invitation was already used. Use your secure link, or request a new one with your email address.', 409, { code: 'invitation_used' });
  if (!kickoff.invitationExpiresAt || kickoff.invitationExpiresAt < new Date()) throw invalid('This invitation link has expired. Ask us for a new one, or start without it.', 410, { code: 'invitation_expired' });
  const organization = await Organization.findByPk(kickoff.organizationId);
  const contact = await Contact.findOne({ where: { organizationId: kickoff.organizationId, deletedAt: null, archivedAt: null }, order: [['isPrimary', 'DESC'], ['createdAt', 'ASC']] });
  return {
    conversationCompleted: kickoff.conversationCompleted,
    prefill: {
      businessName: organization?.name || '',
      contactName: contact?.name || '',
      contactEmail: contact?.email || '',
      contactPhone: contact?.phone || organization?.phone || '',
      website: organization?.website || '',
    },
  };
}

// ---- The team's side (authenticated, agency-scoped by the caller's context).

async function opportunityInAgency(ctx, opportunityId) {
  const opportunity = await Opportunity.findOne({ where: { id: opportunityId, agencyOrganizationId: ctx.agencyId, deletedAt: null } });
  if (!opportunity) throw invalid('Lead not found', 404);
  return opportunity;
}

const WORK_LABELS = {
  intake: 'Waiting for payment', ready_for_review: 'Ready for TWG’s initial review', in_review: 'TWG is reviewing', in_progress: 'Project underway',
};

async function adminView(ctx, opportunityId) {
  await opportunityInAgency(ctx, opportunityId);
  const kickoff = await ProjectKickoff.findOne({ where: { opportunityId, agencyOrganizationId: ctx.agencyId } });
  if (!kickoff) return { kickoff: null, siteConfigured: Boolean(env.KICKOFF_SITE_URL) };
  await syncKickoff(kickoff);
  const stored = await assets.listStored(kickoff.id);
  const changedBy = kickoff.workStatusChangedByUserId ? await User.findByPk(kickoff.workStatusChangedByUserId, { attributes: ['id', 'name'] }) : null;
  return {
    siteConfigured: Boolean(env.KICKOFF_SITE_URL),
    kickoff: {
      id: kickoff.id,
      answers: kickoff.answers,
      labels: LABELS,
      submittedAt: kickoff.submittedAt,
      lastClientUpdateAt: kickoff.lastClientUpdateAt,
      paymentStatus: kickoff.paymentStatus,
      paidAt: kickoff.paidAt,
      workStatus: kickoff.workStatus,
      workStatusLabel: WORK_LABELS[kickoff.workStatus],
      workStatusChangedAt: kickoff.workStatusChangedAt,
      workStatusChangedBy: changedBy,
      conversationCompleted: kickoff.conversationCompleted,
      invitation: kickoff.invitationTokenHash ? { expiresAt: kickoff.invitationExpiresAt, acceptedAt: kickoff.invitationAcceptedAt } : null,
      outstanding: outstandingItems(kickoff.answers, stored),
      requestedExtras: requestedExtras(kickoff.answers),
      summary: kickoff.submittedAt ? summaryLines(kickoff.answers, stored) : [],
      assets: await assets.withSignedUrls(stored),
      clientConfirmationSentAt: kickoff.clientConfirmationSentAt,
    },
  };
}

/**
 * A personalized kickoff link for a lead the team has spoken with: an
 * opaque, expiring token that pre-fills their details and marks the first
 * conversation as done. Returned once — only its hash is stored.
 */
async function createInvitation(ctx, opportunityId) {
  if (!env.KICKOFF_SITE_URL) throw invalid('Next-steps links aren’t switched on yet. Create a payment link under Offers & payments instead.', 503);
  const opportunity = await opportunityInAgency(ctx, opportunityId);
  if (opportunity.stage === 'won' || opportunity.stage === 'lost') throw invalid('This deal is closed. Start a new deal to send a kickoff link.', 409);
  if (opportunity.doNotContact) throw invalid('This business is marked do not contact.', 409);
  const raw = generateRawToken(32);
  const expiresAt = new Date(Date.now() + env.KICKOFF_INVITATION_TTL_DAYS * 86400000);
  const existing = await ProjectKickoff.findOne({ where: { opportunityId } });
  if (existing?.submittedAt) throw invalid('This lead already completed the kickoff — see it below.', 409, { code: 'already_submitted' });
  const fields = {
    invitationTokenHash: hashToken(raw), invitationExpiresAt: expiresAt, invitedByUserId: ctx.userId, invitationAcceptedAt: null, conversationCompleted: true,
  };
  if (existing) await existing.update(fields);
  else {
    await ProjectKickoff.create({
      agencyOrganizationId: ctx.agencyId, organizationId: opportunity.organizationId, opportunityId, ...fields,
    });
  }
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'kickoff.invitation_created', targetType: 'Opportunity', targetId: opportunityId, metadata: { expiresAt }, req: ctx.req,
  });
  return { url: `${env.KICKOFF_SITE_URL}/get-started/?invite=${raw}`, expiresAt };
}

/** The team moves project work forward; payment status is never changed here. */
async function setWorkStatus(ctx, opportunityId, workStatus) {
  if (!['ready_for_review', 'in_review', 'in_progress'].includes(workStatus)) throw invalid('Unknown project status.');
  await opportunityInAgency(ctx, opportunityId);
  const kickoff = await ProjectKickoff.findOne({ where: { opportunityId, agencyOrganizationId: ctx.agencyId } });
  if (!kickoff) throw invalid('This lead has no kickoff.', 404);
  await syncKickoff(kickoff);
  if (kickoff.paymentStatus !== 'paid') throw invalid('Project status can change once the first payment is confirmed.', 409);
  const from = kickoff.workStatus;
  await kickoff.update({ workStatus, workStatusChangedAt: new Date(), workStatusChangedByUserId: ctx.userId });
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'kickoff.work_status_changed', targetType: 'ProjectKickoff', targetId: kickoff.id, metadata: { from, to: workStatus }, req: ctx.req,
  });
  return adminView(ctx, opportunityId);
}

/** What the kickoff adds to the sale → client handoff (only fills blanks). */
async function handoffDetails(opportunityId) {
  const kickoff = await ProjectKickoff.findOne({ where: { opportunityId, submittedAt: { [Op.ne]: null } } });
  if (!kickoff) return null;
  const stored = await assets.listStored(kickoff.id);
  const { answers } = kickoff;
  const outstanding = outstandingItems(answers, stored);
  const has = (kind) => stored.some((a) => a.kind === kind);
  const links = String(answers.social?.links || '').split(/\s+/).filter((l) => /^https?:\/\//i.test(l));
  const find = (re) => links.find((l) => re.test(l)) || '';
  return {
    website: answers.existingWebsite?.url || null,
    requirements: summaryLines(answers, stored).filter((line) => /^(Main goal|Pages|Requested features[^:]*|Features|Feature notes|Domain|Brand colors|Inspiration|Content notes|Notes):/.test(line)).join('\n'),
    missingInfo: outstanding.map((i) => `${i.label}${i.kind === 'help' ? ' (wants help)' : ''}`).join('; '),
    socialLinks: {
      facebook: find(/facebook\.com|fb\.com/i), instagram: find(/instagram\.com/i), linkedin: find(/linkedin\.com/i), google: find(/google\.|g\.page|goo\.gl/i),
    },
    checklist: { logo: has('logo'), photos: has('photo'), content: has('content') || Boolean(answers.materials?.content?.notes) },
  };
}

module.exports = {
  start,
  getForClient,
  update,
  addDetails,
  recover,
  invitationPreview,
  clientView,
  adminView,
  createInvitation,
  setWorkStatus,
  handoffDetails,
};
