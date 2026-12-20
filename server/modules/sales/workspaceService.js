'use strict';
const cadence = require('./cadenceService');
const { env } = require('../../core/config/env');

const crypto = require('node:crypto');
const { Op } = require('sequelize');
const {
  sequelize, Opportunity, Organization, Lead, Contact, LeadNote, OutreachActivity, User, InboundSubmission, PaymentLinkRequest, SalesPayment, AuditLog,
} = require('../../models');
const { recordAudit } = require('../../core/audit/auditService');
const { notify } = require('../../core/notifications/notificationService');
const {
  STAGES, STAGE_LABELS, OUTCOMES, CHANNELS, NEXT_ACTION_TYPES, isForward, QUALIFICATION_FIELDS, STAGE_GUIDE, CLOSE_REASONS, NURTURE_REASONS,
  STALL_DAYS, stallInfo, missingForStage, INTEREST_LEVELS, QUALIFICATION_LABELS, IN_QUALIFICATION, LIFECYCLE_LABELS, lifecycleOf,
} = require('../../core/crm/pipelineCatalog');
const opportunityService = require('../crm/opportunityService');
const handoffService = require('./handoffService');
const stripeService = require('./stripeService');
const paymentRequestService = require('./paymentRequestService');
const channels = require('./channelService');
const contactDiscovery = require('./contactDiscoveryService');
const introEmail = require('./introEmailService');
const {
  invalid, isUniqueViolation, assertNoSecrets, isEmail, formatMoney,
} = require('./salesCommon');

/**
 * The lead workspace (ADR 0011): everything about one deal in one place,
 * the recommended next step, and the quick outcome flow that records what
 * happened and schedules what happens next.
 */

const OPEN_REQUEST = ['created', 'sent', 'processing'];
const USER_ATTRS = ['id', 'name', 'email'];

async function loadOpportunity(ctx, opportunityId, { transaction, lock } = {}) {
  const opportunity = await Opportunity.findOne({
    where: { id: opportunityId, agencyOrganizationId: ctx.agencyId, deletedAt: null },
    ...(transaction ? { transaction } : {}),
    ...(lock && transaction ? { lock: transaction.LOCK.UPDATE } : {}),
  });
  if (!opportunity) throw invalid('Lead not found', 404);
  return opportunity;
}

function contactMethods(business, contacts) {
  const usable = contacts.filter((c) => !c.doNotContact);
  return {
    phone: Boolean(business.phone || usable.some((c) => c.phone)),
    email: Boolean(business.email || usable.some((c) => c.email)),
  };
}

function isOverdue(date) {
  return date && new Date(date) < new Date();
}

const QUAL_ASK = {
  qualNeed: 'what they need help with',
  qualService: 'which service fits',
  qualDecisionMaker: 'who makes the decision',
  qualTiming: 'when they want it done',
  qualBudget: 'what budget they have in mind',
};
// What to find out next, by stage — progressive, never all at once.
const ASK_BY_STAGE = {
  new: ['qualNeed'],
  contacting: ['qualNeed', 'qualDecisionMaker'],
  qualified: ['qualService', 'qualDecisionMaker', 'qualTiming', 'qualBudget'],
  proposal: ['qualDecisionMaker', 'qualBudget', 'qualTiming'],
  awaiting_payment: [],
  nurture: ['qualTiming'],
};
const ACTION_FOR_TYPE = {
  call: 'call', email: 'email', text: 'sms', follow_up: 'log', meeting: 'log', send_offer: 'offer', payment_follow_up: 'check_payment', handoff: 'handoff', other: 'log',
};

/** "today", "yesterday", "3 days ago", "tomorrow", "in 4 days". */
function when(date, now = Date.now()) {
  if (!date) return '';
  const days = Math.round((new Date(date).getTime() - now) / 86400000);
  if (days === 0) return 'today';
  if (days === -1) return 'yesterday';
  if (days === 1) return 'tomorrow';
  return days < 0 ? `${-days} days ago` : `in ${days} days`;
}

/**
 * The single most useful next step for this lead, in priority order, and
 * why (ADR 0013): the facts that led to it, the action to take, and what
 * to find out in the next conversation. Only ever derived from recorded
 * facts — never a score.
 */
function recommend({
  opportunity, business, contacts, activities, requests, handoff, hasSale, canReachOut = false,
}) {
  const methods = contactMethods(business, contacts);
  const outbound = activities.filter((a) => a.direction === 'outbound');
  const inbound = activities.filter((a) => a.direction === 'inbound');
  const lastInbound = inbound[0] || null;
  const sinceReply = lastInbound ? outbound.filter((a) => new Date(a.occurredAt) > new Date(lastInbound.occurredAt)) : outbound;
  const reached = activities.some((a) => a.direction === 'inbound' || (a.outcome && OUTCOMES[a.outcome]?.connected));
  const openRequest = requests.find((r) => r.isOpen);
  const problemRequest = requests.find((r) => ['failed', 'expired'].includes(r.status) && !r.replacedByRequestId);
  const stall = stallInfo(opportunity);
  const ask = (ASK_BY_STAGE[opportunity.stage] || []).filter((key) => !opportunity[key]).slice(0, 3).map((key) => QUAL_ASK[key]);
  const firstChoice = methods.phone ? 'call' : 'email';

  const why = [];
  if (opportunity.lastInteractionAt) why.push(`Last activity ${when(opportunity.lastInteractionAt)}${opportunity.lastInteractionSummary ? `: ${opportunity.lastInteractionSummary}` : ''}.`);
  if (sinceReply.length >= 2 && !opportunity.replyNeededSince) why.push(`${sinceReply.length} attempts ${lastInbound ? 'since their last reply' : 'so far'} with no reply.`);
  if (stall) why.push(`No activity for ${stall.days} days — deals at this stage stall after ${stall.limit}.`);

  const result = (rec) => ({
    why, ask, action: null, tip: null, ...rec,
  });

  // Sent back from Reach out (ADR 0021): whoever reaches out finishes the research here.
  if (opportunity.qualificationStatus === 'needs_research' && canReachOut) {
    return result({
      key: 'sent_back',
      label: 'Needs a way to reach them',
      detail: 'Sent back from Reach out. Add their email, Facebook or Instagram page, or contact form below, then put it back in the queue.',
      tone: 'warning',
      why: [],
      ask: [],
      action: { type: 'back_to_outreach', label: 'Back to Reach out' },
    });
  }
  if (IN_QUALIFICATION.includes(opportunity.qualificationStatus)) {
    return result({
      key: 'in_qualification',
      label: QUALIFICATION_LABELS[opportunity.qualificationStatus],
      detail: opportunity.qualificationNote || 'This lead is still being researched and isn’t in a sales queue yet.',
      tone: 'muted',
      why: [],
      ask: [],
      action: { type: 'qualify', label: 'Open qualification' },
    });
  }
  if (opportunity.doNotContact) {
    return result({
      key: 'do_not_contact', label: 'Do not contact', detail: opportunity.doNotContactReason || 'This business asked not to be contacted.', tone: 'muted', why: [], ask: [],
    });
  }
  if (opportunity.stage === 'won') {
    const base = { why: [], ask: [], action: { type: 'handoff', label: 'Open the handoff' } };
    if (!handoff) return result({ ...base, key: 'handoff', label: 'Prepare the handoff', detail: 'Payment received — the handoff is being prepared.', tone: 'info' });
    if (handoff.status === 'failed') return result({ ...base, key: 'retry_handoff', label: 'Retry the client setup', detail: handoff.lastError || 'Payment arrived but the client setup failed.', tone: 'danger' });
    // Approved sales go to a client manager for onboarding (ADR 0016).
    if (opportunity.clientManagerUserId && handoff.status !== 'complete') {
      return result({
        key: 'onboarding', label: 'With onboarding', detail: `${opportunity.clientManager?.name || 'The client manager'} is onboarding this client.`, tone: 'success', why: [], ask: [], action: { type: 'client', label: 'Open client' },
      });
    }
    if (handoff.status !== 'complete') {
      return result({
        ...base,
        key: 'handoff',
        label: 'Complete the handoff',
        detail: handoff.missingEssential ? `${handoff.missingEssential} essential item${handoff.missingEssential === 1 ? '' : 's'} still missing before the team can start.` : 'Everything essential is in — confirm it so the client team can start.',
        tone: 'primary',
        tip: 'The client team works only from what’s in the handoff — services, promises, access and dates.',
      });
    }
    return result({
      key: 'done', label: 'Handed off', detail: 'This client is with the delivery team.', tone: 'success', why: [], ask: [], action: { type: 'client', label: 'Open client' },
    });
  }
  // Closing approval (ADR 0016): a confirmed payment is not a client until approved.
  if (opportunity.stage !== 'lost' && opportunity.closingStatus === 'submitted') {
    return result({
      key: 'awaiting_approval', label: 'Waiting for closing approval', detail: 'An admin reviews the sale, then it becomes a client and goes to onboarding.', tone: 'info', why: [], ask: [],
    });
  }
  if (opportunity.stage !== 'lost' && opportunity.closingStatus === 'returned') {
    return result({
      key: 'closing_returned',
      label: 'Sale returned — fix and resubmit',
      detail: opportunity.closingReviewNote || 'An admin sent this sale back.',
      tone: 'warning',
      action: { type: 'submit_closing', label: 'Review and resubmit' },
    });
  }
  if (opportunity.stage !== 'lost' && opportunity.paymentConfirmedAt && opportunity.closingStatus !== 'approved') {
    return result({
      key: 'submit_closing',
      label: 'Submit the sale for approval',
      detail: `Payment confirmed ${when(opportunity.paymentConfirmedAt)}. Submit it so an admin can approve the new client.`,
      tone: 'primary',
      why: [],
      ask: [],
      action: { type: 'submit_closing', label: 'Submit for approval' },
    });
  }
  if (opportunity.stage === 'lost') {
    return result({
      key: 'closed', label: 'Closed — lost', detail: opportunity.lostReason || 'No further action needed.', tone: 'muted', why: [], ask: [],
    });
  }
  if (opportunity.replyNeededSince) {
    const channel = lastInbound?.channel === 'sms' ? 'sms' : (lastInbound?.channel === 'call' ? 'call' : 'email');
    return result({
      key: 'reply',
      label: 'Reply to their message',
      detail: `They replied ${when(opportunity.replyNeededSince)} and are waiting on you.`,
      tone: 'danger',
      action: { type: channel, label: channel === 'sms' ? 'Text back' : channel === 'call' ? 'Call back' : 'Reply by email' },
      tip: 'Answer their question first, then agree one concrete next step and log it.',
    });
  }
  // Email first (ADR 0014): a personal introduction email is the default
  // first touch, so a lead without an email needs contact research next.
  if (!methods.email && !outbound.length) {
    const research = business.contactResearch || {};
    const checking = research.status === 'checking';
    return result({
      key: 'find_email',
      label: checking ? 'Finding their email…' : 'Find their email',
      detail: research.summary || (business.website ? 'Check their website and Facebook page for a public email.' : 'No website listed — their Facebook page is the most likely place to find an email.'),
      tone: 'warning',
      action: { type: 'find_email', label: checking ? 'View progress' : 'Find email' },
      tip: methods.phone ? 'A phone number is on file as a backup, but start with a personal email once you have an address.' : null,
    });
  }
  if (!methods.phone && !methods.email) {
    return result({
      key: 'add_contact', label: 'Add contact info', detail: 'There is no phone number or email for this business yet.', tone: 'warning', action: { type: 'find_email', label: 'Find email' },
      tip: business.website ? 'Their website’s contact page usually lists an email.' : 'Their Facebook page often lists an email.',
    });
  }
  if (!outbound.length) {
    return result({
      key: 'first_contact',
      label: 'Send an introduction email',
      detail: opportunity.outreachReason
        ? 'Your reason for reaching out is saved — draft a short, personal email, review it and send.'
        : 'Note one specific, supported reason to reach out, then draft a short personal email.',
      tone: 'primary',
      action: { type: 'intro_email', label: 'Draft email' },
      tip: 'Mention only what you actually checked — for example that no website turned up on their Google listing.',
    });
  }
  if (problemRequest && !openRequest && !hasSale) {
    return result({
      key: 'payment_problem',
      label: problemRequest.status === 'expired' ? 'Send a new payment link' : 'Follow up on the failed payment',
      detail: `The last payment request ${problemRequest.status === 'expired' ? 'expired before it was paid' : 'failed'}.`,
      tone: 'warning',
      action: { type: 'offer', label: 'Open offers & payments' },
      tip: problemRequest.status === 'expired' ? 'Check they still want to go ahead, then send a fresh link.' : 'Call to check the card details — a new link can be sent right after.',
    });
  }
  if (openRequest && !openRequest.sentAt) {
    return result({
      key: 'send_payment_link', label: 'Send the payment link', detail: 'A payment link was created but not sent yet. Copying it does not count as sending.', tone: 'primary', action: { type: 'offer', label: 'Send the link' },
    });
  }
  if (openRequest) {
    why.unshift(`Payment link sent ${when(openRequest.sentAt)} — not paid yet.`);
    return result({
      key: 'payment_follow_up',
      label: 'Follow up on payment',
      detail: 'Check whether they have questions before paying.',
      tone: isOverdue(opportunity.nextActionAt) ? 'warning' : 'info',
      action: { type: methods.phone ? 'call' : 'email', label: methods.phone ? 'Call about the payment' : 'Email about the payment' },
      tip: 'If they paid another way, record the payment manually so the deal is marked Won.',
    });
  }
  if (isOverdue(opportunity.nextActionAt)) {
    const type = ACTION_FOR_TYPE[opportunity.nextActionType] || 'log';
    why.unshift(`Planned ${labelForNextAction(opportunity.nextActionType).toLowerCase()} was due ${when(opportunity.nextActionAt)}${opportunity.nextActionNote ? ` (${opportunity.nextActionNote})` : ''}.`);
    return result({
      key: 'overdue',
      label: `Overdue: ${labelForNextAction(opportunity.nextActionType)}`,
      detail: opportunity.nextActionNote || 'This follow-up is past due.',
      tone: 'warning',
      action: { type, label: type === 'log' ? 'Log what happened' : labelForNextAction(opportunity.nextActionType) },
      tip: sinceReply.length >= 4 && !reached ? 'Several attempts without reaching them — try another channel, or move it to Nurture with a revisit date.' : null,
    });
  }
  if (opportunity.stage === 'proposal') {
    return result({
      key: 'create_payment_link',
      label: ask.length ? 'Confirm the details, then send the offer' : 'Send the offer and payment link',
      detail: ask.length ? 'Before asking for payment, make sure you know the points below.' : 'They’re ready — send a secure Stripe link with the agreed services.',
      tone: 'primary',
      action: { type: 'offer', label: 'Create payment link' },
    });
  }
  if (opportunity.stage === 'qualified') {
    return result({
      key: 'prepare_offer',
      label: 'Book a meeting or prepare an offer',
      detail: 'They’re interested — agree the next concrete step while it’s warm.',
      tone: 'primary',
      action: { type: firstChoice, label: firstChoice === 'call' ? 'Call to book it' : 'Email to book it' },
      tip: 'Suggest two specific times rather than asking when suits them.',
    });
  }
  if (!opportunity.nextActionAt) {
    return result({
      key: 'schedule',
      label: 'Schedule a follow-up',
      detail: 'Every open lead needs a next step and a date, or it slips through.',
      tone: 'warning',
      action: { type: 'schedule', label: 'Set the next step' },
      tip: sinceReply.length >= 4 && !reached ? 'No response after several tries — schedule one last attempt, or park it in Nurture.' : null,
    });
  }
  if (stall) {
    return result({
      key: 'stalled',
      label: 'Re-engage this deal',
      detail: `Nothing has happened for ${stall.days} days. The next step is ${when(opportunity.nextActionAt)} — consider moving it sooner.`,
      tone: 'warning',
      action: { type: firstChoice, label: firstChoice === 'call' ? 'Call now' : 'Send a follow-up' },
    });
  }
  const type = ACTION_FOR_TYPE[opportunity.nextActionType] || 'log';
  return result({
    key: 'scheduled',
    label: `Next: ${labelForNextAction(opportunity.nextActionType)} ${when(opportunity.nextActionAt)}`,
    detail: opportunity.nextActionNote || 'Nothing else is needed before then.',
    tone: 'info',
    action: type === 'log' ? null : { type, label: labelForNextAction(opportunity.nextActionType) },
  });
}

const NEXT_ACTION_LABELS = {
  call: 'Call', email: 'Email', text: 'Text', follow_up: 'Follow up', meeting: 'Meeting', send_offer: 'Send offer', payment_follow_up: 'Payment follow-up', handoff: 'Handoff', other: 'Follow up',
};
function labelForNextAction(type) {
  return NEXT_ACTION_LABELS[type] || 'Follow up';
}

function presentActivity(a) {
  const json = a.toJSON ? a.toJSON() : a;
  return {
    id: json.id,
    channel: json.channel || json.type,
    direction: json.direction,
    origin: json.origin,
    outcome: json.outcome,
    outcomeLabel: json.outcome ? OUTCOMES[json.outcome]?.label || json.outcome : null,
    status: json.status,
    subject: json.subject,
    body: json.body,
    note: json.note,
    toAddress: json.toAddress,
    fromAddress: json.fromAddress,
    provider: json.provider,
    providerMessageId: json.providerMessageId,
    // V2 Phase 4: what a reply means, with a summary and the suggested next step.
    intent: json.intent || null,
    intentLabel: json.intentDetail?.label || null,
    intentSummary: json.intentDetail?.summary || null,
    intentNextStep: json.intentDetail?.nextStep || null,
    laterDate: json.intentDetail?.laterDate || null,
    errorMessage: json.errorMessage,
    durationSeconds: json.durationSeconds,
    occurredAt: json.occurredAt || json.createdAt,
    createdAt: json.createdAt,
    user: json.user ? { id: json.user.id, name: json.user.name } : null,
    contact: json.contact ? { id: json.contact.id, name: json.contact.name } : null,
  };
}

function presentBusiness(organization, lead) {
  return {
    id: organization.id,
    name: organization.name,
    type: organization.type,
    phone: organization.phone,
    email: organization.email,
    website: organization.website,
    addressLine1: organization.addressLine1,
    city: organization.city,
    state: organization.state,
    postalCode: organization.postalCode,
    category: organization.category,
    detailsSource: organization.detailsSource || {},
    googleMapsUrl: lead?.googleMapsUrl || null,
    rating: lead?.rating ? Number(lead.rating) : null,
    reviewCount: lead?.reviewCount ?? null,
    listingSource: lead?.source || null,
    facebookUrl: organization.facebookUrl || null,
    socialLinks: organization.socialLinks || [],
    contactResearch: contactDiscovery.present(organization),
  };
}

/** Stage meanings, requirements and reasons, for the workspace's stage and outcome forms. */
function pipelineGuide() {
  return {
    stages: STAGES.map((key) => ({
      key, label: STAGE_LABELS[key], ...STAGE_GUIDE[key], stallDays: STALL_DAYS[key] || null,
      requiresLabels: (STAGE_GUIDE[key]?.requires || []).map((r) => QUALIFICATION_FIELDS[r] || (r === 'closeReason' ? 'Reason' : 'Date to revisit')),
    })),
    qualificationFields: Object.entries(QUALIFICATION_FIELDS).map(([key, label]) => ({ key, label })),
    closeReasons: Object.entries(CLOSE_REASONS).map(([key, label]) => ({ key, label })),
    nurtureReasons: NURTURE_REASONS.map((key) => ({ key, label: CLOSE_REASONS[key] })),
  };
}

/** The approved services, prices, portfolio and pitch the workspace keeps in Settings (ADR 0013). */
function salesKitFor(ctx) {
  const kit = ctx.authContext?.organization?.settings?.salesKit || {};
  return {
    pitch: kit.pitch || '',
    services: Array.isArray(kit.services) ? kit.services : [],
    portfolio: Array.isArray(kit.portfolio) ? kit.portfolio : [],
    objections: Array.isArray(kit.objections) ? kit.objections : [],
  };
}

/**
 * One owner per lead (ADR 0013): contacting someone else's lead needs an
 * explicit confirmation, so two people never work the same business
 * without knowing. An unassigned lead becomes yours on first contact.
 */
async function claimForOutreach(ctx, opportunity, { confirmOwner = false, transaction } = {}) {
  if (opportunity.assignedToUserId && opportunity.assignedToUserId !== ctx.userId) {
    if (confirmOwner) return;
    const owner = await User.findByPk(opportunity.assignedToUserId, { attributes: ['id', 'name'], ...(transaction ? { transaction } : {}) });
    throw invalid(`${owner?.name || 'Someone else'} owns this lead. Check with them first, or confirm to contact it anyway.`, 409, {
      code: 'owned_by_other', owner: owner ? { id: owner.id, name: owner.name } : null,
    });
  }
  if (!opportunity.assignedToUserId) await opportunity.update({ assignedToUserId: ctx.userId }, transaction ? { transaction } : undefined);
}

const HISTORY_ACTIONS = {
  'opportunity.created': 'Added to Leadzaro',
  'qualification.completed': 'Qualified',
  'qualification.merged': 'Qualified (research added to this lead)',
  'qualification.research_added': 'Research added',
  'qualification.review_requested': 'Saved for a duplicate check',
  'qualification.review_resolved': 'Duplicate check settled',
  'qualification.status_changed': 'Qualification status changed',
  'qualification.returned': 'Returned to the qualifier',
  'opportunity.assigned': 'Assigned',
  'opportunity.stage_changed': 'Stage changed',
  'sales.do_not_contact_set': 'Marked do not contact',
  'sales.do_not_contact_cleared': 'Do-not-contact lifted',
};

/**
 * Who researched, qualified, assigned, accepted, returned and contacted
 * this lead, and when (ADR 0017) — from the audit log and the activity
 * record, newest first. Read-only.
 */
async function handoffHistory(ctx, opportunity, activities) {
  const rows = await AuditLog.findAll({
    where: {
      organizationId: ctx.agencyId, targetType: 'Opportunity', targetId: String(opportunity.id), action: Object.keys(HISTORY_ACTIONS),
    },
    order: [['createdAt', 'DESC']],
    limit: 40,
  });
  const ids = new Set(rows.flatMap((r) => [r.actorUserId, r.metadata?.assigneeUserId, r.metadata?.userId]).filter(Boolean));
  if (opportunity.salesAcceptedByUserId) ids.add(opportunity.salesAcceptedByUserId);
  const users = ids.size ? await User.findAll({ where: { id: [...ids] }, attributes: ['id', 'name'] }) : [];
  const who = (id) => users.find((u) => u.id === id)?.name || null;
  const detail = (r) => {
    const m = r.metadata || {};
    switch (r.action) {
      case 'qualification.completed':
      case 'qualification.merged': return m.assigneeUserId ? `Handed to ${who(m.assigneeUserId) || 'sales'}` : 'Ready for assignment';
      case 'qualification.returned': return m.reason || null;
      case 'qualification.status_changed': return QUALIFICATION_LABELS[m.status] || null;
      case 'qualification.review_resolved': return { separate: 'A separate business', merge: 'Merged into the existing lead', dismiss: 'Dismissed as a duplicate' }[m.resolution] || null;
      case 'opportunity.assigned': return m.userId ? `To ${who(m.userId) || 'a teammate'}` : null;
      case 'opportunity.stage_changed': return `${STAGE_LABELS[m.from] || m.from} → ${STAGE_LABELS[m.to] || m.to}${m.reason === 'outcome' ? ' (from a logged outcome)' : ''}`;
      case 'sales.do_not_contact_set':
      case 'sales.do_not_contact_cleared': return m.reason || null;
      default: return null;
    }
  };
  const items = rows.map((r) => ({
    key: r.id, label: HISTORY_ACTIONS[r.action], detail: detail(r), by: who(r.actorUserId), at: r.createdAt,
  }));
  if (opportunity.salesAcceptedAt) items.push({ key: 'accepted', label: 'Accepted by sales', detail: null, by: who(opportunity.salesAcceptedByUserId), at: opportunity.salesAcceptedAt });
  const outbound = activities.filter((a) => a.direction === 'outbound' && !['failed', 'undelivered'].includes(a.status || ''));
  const first = outbound[outbound.length - 1];
  if (first) items.push({ key: 'first_contact', label: 'First contacted', detail: first.outcomeLabel || first.subject || first.channel, by: first.user?.name || null, at: first.occurredAt });
  return items.sort((a, b) => new Date(b.at) - new Date(a.at));
}

async function getWorkspace(ctx, opportunityId) {
  const opportunity = await Opportunity.findOne({
    where: { id: opportunityId, agencyOrganizationId: ctx.agencyId, deletedAt: null },
    include: [
      { model: Organization, as: 'organization' },
      { model: Lead, as: 'sourceLead' },
      { model: User, as: 'assignedTo', attributes: USER_ATTRS },
      { model: User, as: 'creditedTo', attributes: USER_ATTRS },
      { model: User, as: 'qualifiedBy', attributes: USER_ATTRS },
      { model: User, as: 'researcher', attributes: USER_ATTRS },
      { model: User, as: 'clientManager', attributes: USER_ATTRS },
      { model: InboundSubmission, as: 'inboundSubmission' },
    ],
  });
  if (!opportunity) throw invalid('Lead not found', 404);
  const organization = opportunity.organization;
  const lifecycle = lifecycleOf(opportunity, { isClient: organization.type === 'client' });
  const acceptedBy = opportunity.salesAcceptedByUserId ? await User.findByPk(opportunity.salesAcceptedByUserId, { attributes: ['id', 'name'] }) : null;

  const [contacts, activities, notes, requests, payments, handoff, others, stripeCustomer] = await Promise.all([
    Contact.findAll({ where: { organizationId: organization.id, archivedAt: null, deletedAt: null }, order: [['isPrimary', 'DESC'], ['createdAt', 'ASC']] }),
    OutreachActivity.findAll({
      where: { organizationId: ctx.agencyId, opportunityId, deletedAt: null, archivedAt: null },
      include: [{ model: User, as: 'user', attributes: ['id', 'name'] }, { model: Contact, as: 'contact', attributes: ['id', 'name'] }],
      order: [['createdAt', 'DESC']],
      limit: 200,
    }),
    LeadNote.findAll({
      where: {
        organizationId: ctx.agencyId,
        [Op.or]: [{ opportunityId }, ...(opportunity.sourceLeadId ? [{ leadId: opportunity.sourceLeadId, opportunityId: null }] : [])],
      },
      include: [{ model: User, as: 'user', attributes: ['id', 'name'] }],
      order: [['createdAt', 'DESC']],
      limit: 200,
    }),
    paymentRequestService.listForOpportunity(ctx, opportunityId),
    SalesPayment.findAll({
      where: { agencyOrganizationId: ctx.agencyId, organizationId: organization.id },
      include: [{ model: User, as: 'recordedBy', attributes: ['id', 'name'] }],
      order: [['paidAt', 'DESC']],
    }),
    handoffService.getForOpportunity(ctx.agencyId, opportunityId),
    Opportunity.findAll({
      where: {
        organizationId: organization.id, agencyOrganizationId: ctx.agencyId, deletedAt: null, id: { [Op.ne]: opportunityId },
      },
      attributes: ['id', 'title', 'stage', 'createdAt', 'archivedAt'],
      order: [['createdAt', 'DESC']],
    }),
    stripeService.describeLink(ctx.agencyId, organization.id),
  ]);

  const presentedActivities = activities.map(presentActivity);
  const business = presentBusiness(organization, opportunity.sourceLead);
  const hasSale = payments.some((p) => p.opportunityId === opportunityId && p.kind === 'initial');
  const primary = contacts.find((c) => c.isPrimary) || contacts[0] || null;

  return {
    opportunity: {
      id: opportunity.id,
      title: opportunity.title,
      stage: opportunity.stage,
      stageLabel: STAGE_LABELS[opportunity.stage] || opportunity.stage,
      legacyStage: opportunity.legacyStage,
      valueCents: opportunity.valueCents,
      currency: opportunity.currency || 'usd',
      assignedTo: opportunity.assignedTo,
      creditedTo: opportunity.creditedTo,
      nextActionAt: opportunity.nextActionAt,
      nextActionType: opportunity.nextActionType,
      nextActionNote: opportunity.nextActionNote,
      lastInteractionAt: opportunity.lastInteractionAt,
      lastInteractionSummary: opportunity.lastInteractionSummary,
      replyNeededSince: opportunity.replyNeededSince,
      doNotContact: opportunity.doNotContact,
      doNotContactReason: opportunity.doNotContactReason,
      lostReason: opportunity.lostReason,
      wonAt: opportunity.wonAt,
      archivedAt: opportunity.archivedAt,
      isTest: opportunity.isTest,
      score: opportunity.score,
      scoreReason: opportunity.scoreReason,
      createdAt: opportunity.createdAt,
      stageChangedAt: opportunity.stageChangedAt,
      closeReasonCode: opportunity.closeReasonCode,
      outreachReason: opportunity.outreachReason || null,
      outreachEvidence: opportunity.outreachEvidence || null,
      emailDraft: opportunity.emailDraft || null,
      closeReasonLabel: opportunity.closeReasonCode ? CLOSE_REASONS[opportunity.closeReasonCode] || null : null,
      qualification: Object.fromEntries(Object.keys(QUALIFICATION_FIELDS).map((key) => [key, opportunity[key] || null])),
      stall: stallInfo(opportunity),
      inboundSubmission: opportunity.inboundSubmission,
      paymentStatus: hasSale ? 'paid' : (requests.find((r) => r.isOpen)?.status || null),
      interestLevel: opportunity.interestLevel || 'unknown',
      meeting: opportunity.meeting || null,
      proposal: opportunity.proposal || null,
      paymentConfirmedAt: opportunity.paymentConfirmedAt,
      closingStatus: opportunity.closingStatus,
      closingNote: opportunity.closingNote,
      closingSubmittedAt: opportunity.closingSubmittedAt,
      closingReviewNote: opportunity.closingReviewNote,
      closingException: opportunity.closingException,
      clientManager: opportunity.clientManager || null,
      lifecycle,
      lifecycleLabel: LIFECYCLE_LABELS[lifecycle],
    },
    briefing: await introEmail.briefingFor(ctx, opportunity, organization),
    history: await handoffHistory(ctx, opportunity, presentedActivities),
    qualificationBrief: opportunity.qualificationStatus ? {
      status: opportunity.qualificationStatus,
      statusLabel: QUALIFICATION_LABELS[opportunity.qualificationStatus],
      note: opportunity.qualificationNote,
      qualifiedBy: opportunity.qualifiedBy || null,
      researcher: opportunity.researcher || null,
      qualifiedAt: opportunity.qualifiedAt,
      sources: opportunity.research?.sources || {},
      contacts: Object.fromEntries(Object.entries(opportunity.research?.contacts || {}).map(([k, v]) => [k, { status: v?.status || 'not_checked', sourceUrl: v?.sourceUrl || null }])),
      // The qualifier's handoff and sales accepting it are separate steps (ADR 0017).
      acceptedAt: opportunity.salesAcceptedAt,
      acceptedBy,
      pendingAcceptance: opportunity.qualificationStatus === 'assigned' && !opportunity.salesAcceptedAt && Boolean(opportunity.qualifiedByUserId),
      returns: (opportunity.research?.returns || []).slice(-3),
    } : null,
    closing: {
      // eslint-disable-next-line global-require
      milestones: await require('./closingService').milestones(opportunity),
    },
    business,
    contacts,
    primaryContact: primary,
    otherOpportunities: others,
    activities: presentedActivities,
    notes,
    paymentRequests: requests,
    payments: payments.map((p) => ({ ...p.toJSON(), forThisDeal: p.opportunityId === opportunityId })),
    handoff,
    stripe: stripeCustomer,
    clientId: organization.type === 'client' ? organization.id : null,
    recommendation: recommend({
      opportunity, business, contacts, activities: presentedActivities, requests, handoff, hasSale, canReachOut: ctx.can('outreach.create'),
    }),
    channels: await channels.channelStatus(ctx),
    // The next-steps link opens the website's kickoff page; without one there is nothing to send.
    nextStepsAvailable: Boolean(env.KICKOFF_SITE_URL),
    outreach: await introEmail.outreachContext(ctx, opportunity, organization),
    pipeline: pipelineGuide(),
    salesKit: salesKitFor(ctx),
    ownership: {
      mine: opportunity.assignedToUserId === ctx.userId,
      unassigned: !opportunity.assignedToUserId,
    },
    permissions: {
      send: ctx.can('outreach.send'),
      logOutreach: ctx.can('outreach.create'),
      createPayment: ctx.can('payments.create'),
      customOffer: ctx.can('payments.custom_offer'),
      recordManualPayment: ctx.can('payments.record_manual'),
      assign: ctx.can('leads.assign'),
      managePipeline: ctx.can('crm.manage_pipeline'),
      archive: ctx.can('leads.archive') || ctx.can('crm.manage_pipeline'),
      editBusiness: ctx.can('leads.update'),
      approveClose: ctx.can('sales.approve_close'),
      returnToQualifier: Boolean(opportunity.researcherUserId) && !IN_QUALIFICATION.includes(opportunity.qualificationStatus),
      qualify: ctx.can('qualification.work'),
      // A request not to be contacted is lifted only by a manager (ADR 0017).
      clearDoNotContact: ctx.can('leads.assign'),
      accept: opportunity.qualificationStatus === 'assigned' && (opportunity.assignedToUserId === ctx.userId || !opportunity.assignedToUserId || ctx.can('leads.assign')),
    },
  };
}

const BUSINESS_FIELDS = {
  name: 255, phone: 50, email: 255, website: 500, addressLine1: 255, city: 100, state: 100, postalCode: 20, category: 150,
};
const SOURCE_KEY = { addressLine1: 'address' };

async function updateBusiness(ctx, opportunityId, input) {
  const opportunity = await loadOpportunity(ctx, opportunityId);
  const organization = await Organization.findByPk(opportunity.organizationId);
  const updates = {};
  const detailsSource = { ...(organization.detailsSource || {}) };
  for (const [field, max] of Object.entries(BUSINESS_FIELDS)) {
    if (input[field] === undefined) continue;
    const value = String(input[field] ?? '').trim();
    if (value.length > max) throw invalid(`${field} is too long`);
    if (field === 'name' && !value) throw invalid('Business name is required');
    if (field === 'email' && value && !isEmail(value)) throw invalid('That email address does not look valid.');
    if (field === 'website' && value && !/^(https?:\/\/)?[^\s/$.?#][^\s]*\.[^\s]{2,}$/i.test(value)) throw invalid('That website address does not look valid.');
    updates[field] = value || null;
    if (field !== 'name') {
      const key = SOURCE_KEY[field] || field;
      if (value) detailsSource[key] = 'manual';
      else delete detailsSource[key];
    }
  }
  for (const key of Array.isArray(input.verified) ? input.verified : []) {
    if (['phone', 'email', 'website', 'address'].includes(key) && (organization[key === 'address' ? 'addressLine1' : key])) detailsSource[key] = 'verified';
  }
  if (updates.website && !/^https?:\/\//i.test(updates.website)) updates.website = `https://${updates.website}`;
  // A hand-edited email is the email; the discovery record follows it (ADR 0014).
  if (updates.email !== undefined && updates.email !== organization.email) updates.emailDiscovery = contactDiscovery.discoveryAfterManualEmail(organization, updates.email, ctx.userId);
  await organization.update({ ...updates, detailsSource });
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'sales.business_updated', targetType: 'Organization', targetId: organization.id, metadata: { fields: Object.keys(updates) }, req: ctx.req,
  });
  return getWorkspace(ctx, opportunityId);
}

async function updateDeal(ctx, opportunityId, input) {
  const opportunity = await loadOpportunity(ctx, opportunityId);
  const updates = {};
  if (input.title !== undefined) updates.title = String(input.title || '').trim().slice(0, 200) || null;
  if (input.valueCents !== undefined) {
    const value = input.valueCents === null || input.valueCents === '' ? null : Number(input.valueCents);
    if (value !== null && (!Number.isInteger(value) || value < 0 || value > 100000000)) throw invalid('Deal value must be a whole number of cents');
    updates.valueCents = value;
  }
  await opportunity.update(updates);
  return getWorkspace(ctx, opportunityId);
}

function cleanContact(input) {
  const out = {};
  if (input.name !== undefined) {
    out.name = String(input.name || '').trim().slice(0, 255);
    if (!out.name) throw invalid('Contact name is required');
  }
  if (input.title !== undefined) out.title = String(input.title || '').trim().slice(0, 150) || null;
  if (input.email !== undefined) {
    out.email = String(input.email || '').trim().slice(0, 255) || null;
    if (out.email && !isEmail(out.email)) throw invalid('That email address does not look valid.');
  }
  if (input.phone !== undefined) out.phone = String(input.phone || '').trim().slice(0, 50) || null;
  if (input.doNotContact !== undefined) out.doNotContact = Boolean(input.doNotContact);
  if (input.verified !== undefined) out.verifiedAt = input.verified ? new Date() : null;
  return out;
}

async function addContact(ctx, opportunityId, input) {
  const opportunity = await loadOpportunity(ctx, opportunityId);
  const fields = cleanContact({ name: input.name, ...input });
  const count = await Contact.count({ where: { organizationId: opportunity.organizationId, archivedAt: null, deletedAt: null } });
  await Contact.create({
    ...fields,
    organizationId: opportunity.organizationId,
    agencyOrganizationId: ctx.agencyId,
    source: 'manual',
    isPrimary: count === 0 || Boolean(input.isPrimary),
  });
  if (input.isPrimary && count > 0) {
    const created = await Contact.findOne({ where: { organizationId: opportunity.organizationId }, order: [['createdAt', 'DESC']] });
    await setPrimary(opportunity.organizationId, created.id);
  }
  return getWorkspace(ctx, opportunityId);
}

async function setPrimary(organizationId, contactId) {
  await sequelize.transaction(async (transaction) => {
    await Contact.update({ isPrimary: false }, { where: { organizationId }, transaction });
    await Contact.update({ isPrimary: true }, { where: { organizationId, id: contactId }, transaction });
  });
}

async function loadContact(opportunity, contactId) {
  const contact = await Contact.findOne({ where: { id: contactId, organizationId: opportunity.organizationId, deletedAt: null } });
  if (!contact) throw invalid('Contact not found', 404);
  return contact;
}

async function updateContact(ctx, opportunityId, contactId, input) {
  const opportunity = await loadOpportunity(ctx, opportunityId);
  const contact = await loadContact(opportunity, contactId);
  await contact.update(cleanContact(input));
  if (input.isPrimary) await setPrimary(opportunity.organizationId, contact.id);
  if (input.archived) await contact.update({ archivedAt: new Date(), isPrimary: false });
  return getWorkspace(ctx, opportunityId);
}

async function addNote(ctx, opportunityId, content) {
  const opportunity = await loadOpportunity(ctx, opportunityId);
  const text = String(content || '').trim();
  if (!text) throw invalid('Write something first');
  if (text.length > 5000) throw invalid('Notes are limited to 5,000 characters');
  assertNoSecrets(text, 'Note');
  const note = await LeadNote.create({
    organizationId: ctx.agencyId, userId: ctx.userId, leadId: opportunity.sourceLeadId || null, opportunityId, content: text,
  });
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'lead_note.created', targetType: 'LeadNote', targetId: note.id, req: ctx.req,
  });
  return note;
}

function parseNextAction(input) {
  if (!input || !input.at) return null;
  const at = new Date(input.at);
  if (Number.isNaN(at.getTime())) throw invalid('Choose a valid date for the next step');
  if (at.getTime() > Date.now() + 366 * 86400000) throw invalid('Next step must be within a year');
  const type = NEXT_ACTION_TYPES.includes(input.type) ? input.type : 'follow_up';
  const note = input.note ? String(input.note).trim().slice(0, 500) : null;
  assertNoSecrets(note, 'Next step note');
  return { nextActionAt: at, nextActionType: type, nextActionNote: note };
}

async function setNextAction(ctx, opportunityId, input) {
  const opportunity = await loadOpportunity(ctx, opportunityId);
  const next = parseNextAction(input);
  await opportunity.update(next || { nextActionAt: null, nextActionType: null, nextActionNote: null });
  return getWorkspace(ctx, opportunityId);
}

async function applyStage(ctx, opportunity, stage, {
  lostReason, reason, transaction, closeReasonCode,
} = {}) {
  if (!STAGES.includes(stage)) throw invalid('Unknown stage');
  if (stage === opportunity.stage) return;
  if (stage === 'won') throw invalid('A deal becomes Won automatically when its first payment is received. Use “Record payment” for a payment made outside Stripe.');
  if (opportunity.stage === 'won') throw invalid('This deal is already won and paid — start a new deal for this business instead.', 409);
  const from = opportunity.stage;
  const updates = { stage, stageChangedAt: new Date() };
  if (stage === 'lost') {
    const code = CLOSE_REASONS[closeReasonCode] ? closeReasonCode : 'other';
    updates.closeReasonCode = code;
    updates.lostReason = String(lostReason || '').trim().slice(0, 255) || CLOSE_REASONS[code];
    updates.nextActionAt = null;
    updates.nextActionType = null;
    updates.nextActionNote = null;
  } else if (stage === 'nurture') {
    updates.closeReasonCode = CLOSE_REASONS[closeReasonCode] ? closeReasonCode : 'other';
    if (from === 'lost') updates.lostReason = null;
  } else {
    if (from === 'lost') updates.lostReason = null;
    if (from === 'lost' || from === 'nurture') updates.closeReasonCode = null;
  }
  await opportunity.update(updates, transaction ? { transaction } : undefined);
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'opportunity.stage_changed', targetType: 'Opportunity', targetId: opportunity.id, metadata: { from, to: stage, reason: reason || 'manual' }, req: ctx.req,
  });
}

/**
 * A manual stage move. Moving forward (or closing) first checks the
 * stage's requirements and answers 422 with what's missing, so the
 * form can ask for exactly that (ADR 0013). Moving back is always allowed.
 */
async function changeStage(ctx, opportunityId, {
  stage, lostReason, closeReasonCode, revisitAt, revisitNote,
}) {
  const opportunity = await loadOpportunity(ctx, opportunityId);
  if (!STAGES.includes(stage)) throw invalid('Unknown stage');
  if (stage === opportunity.stage) return getWorkspace(ctx, opportunityId);
  const checks = isForward(opportunity.stage, stage) || stage === 'lost' || stage === 'nurture';
  const revisit = stage === 'nurture' ? parseNextAction({ at: revisitAt, type: 'follow_up', note: revisitNote || `Revisit — ${CLOSE_REASONS[closeReasonCode] || 'check back in'}` }) : null;
  if (checks && stage !== 'won') {
    const missing = missingForStage(stage, opportunity, { closeReasonCode, revisitAt: revisit?.nextActionAt });
    if (missing.length) {
      throw invalid(`Before moving to ${STAGE_LABELS[stage]}: add ${missing.map((m) => m.label.toLowerCase()).join(', ')}.`, 422, { missing, code: 'stage_requirements' });
    }
  }
  if (stage === 'lost' && closeReasonCode === 'other' && !String(lostReason || '').trim()) throw invalid('Say briefly why the deal was lost.', 422, { missing: [{ key: 'lostReason', label: 'Details' }], code: 'stage_requirements' });
  await sequelize.transaction(async (transaction) => {
    await applyStage(ctx, opportunity, stage, { lostReason, closeReasonCode, transaction });
    if (revisit) await opportunity.update(revisit, { transaction });
  });
  return getWorkspace(ctx, opportunityId);
}

const QUAL_LIMITS = {
  qualNeed: 2000, qualService: 200, qualDecisionMaker: 200, qualTiming: 200, qualBudget: 200,
};

/** Progressive qualification: any subset of need, service, decision-maker, timing and budget. */
async function updateQualification(ctx, opportunityId, input) {
  const opportunity = await loadOpportunity(ctx, opportunityId);
  const updates = {};
  for (const [key, max] of Object.entries(QUAL_LIMITS)) {
    if (input[key] === undefined) continue;
    const value = String(input[key] ?? '').trim();
    if (value.length > max) throw invalid(`${QUALIFICATION_FIELDS[key]} is too long (max ${max} characters)`);
    assertNoSecrets(value, QUALIFICATION_FIELDS[key]);
    updates[key] = value || null;
  }
  if (!Object.keys(updates).length) return getWorkspace(ctx, opportunityId);
  await opportunity.update(updates);
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'sales.qualification_updated', targetType: 'Opportunity', targetId: opportunity.id, metadata: { fields: Object.keys(updates) }, req: ctx.req,
  });
  return getWorkspace(ctx, opportunityId);
}

/**
 * Do-not-contact is a restriction on the business, not a stage (ADR 0017):
 * it applies to every deal for the business, survives stage changes, and
 * clears the scheduled next step. Turning it off is a separate, deliberate act.
 */
async function applyDoNotContact(ctx, opportunity, { on, reason, transaction }) {
  const values = on
    ? {
      doNotContact: true, doNotContactAt: new Date(), doNotContactReason: reason || 'Asked not to be contacted', nextActionAt: null, nextActionType: null, nextActionNote: null,
    }
    : { doNotContact: false, doNotContactAt: null, doNotContactReason: null };
  await Opportunity.update(values, { where: { agencyOrganizationId: ctx.agencyId, organizationId: opportunity.organizationId, deletedAt: null }, transaction });
  await opportunity.reload({ transaction });
}

async function setDoNotContact(ctx, opportunityId, { doNotContact, reason }) {
  const opportunity = await loadOpportunity(ctx, opportunityId);
  const on = Boolean(doNotContact);
  const why = String(reason || '').trim().slice(0, 255);
  assertNoSecrets(why, 'Reason');
  if (!on) {
    if (!opportunity.doNotContact) return getWorkspace(ctx, opportunityId);
    if (!ctx.can('leads.assign')) throw invalid('Only a manager can lift do-not-contact. Ask one if the business asked to be contacted again.', 403);
    if (!why) throw invalid('Say why it’s being lifted — for example “They called and asked for a quote”.', 422, { field: 'reason' });
  } else if (opportunity.doNotContact) return getWorkspace(ctx, opportunityId);
  await sequelize.transaction((transaction) => applyDoNotContact(ctx, opportunity, { on, reason: why, transaction }));
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: on ? 'sales.do_not_contact_set' : 'sales.do_not_contact_cleared', targetType: 'Opportunity', targetId: opportunity.id, metadata: { reason: why || null }, req: ctx.req,
  });
  return getWorkspace(ctx, opportunityId);
}

/** Sales accepts a qualifier's handoff (ADR 0017). Contacting the lead also counts as accepting it. */
async function acceptLead(ctx, opportunityId) {
  const opportunity = await loadOpportunity(ctx, opportunityId);
  if (opportunity.qualificationStatus !== 'assigned') throw invalid('This lead isn’t waiting for sales to accept it.', 409);
  if (opportunity.assignedToUserId && opportunity.assignedToUserId !== ctx.userId && !ctx.can('leads.assign')) {
    throw invalid('This lead is assigned to someone else.', 403);
  }
  if (!opportunity.salesAcceptedAt) {
    await opportunity.update({ salesAcceptedAt: new Date(), salesAcceptedByUserId: ctx.userId, ...(opportunity.assignedToUserId ? {} : { assignedToUserId: ctx.userId }) });
    await recordAudit({
      organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'sales.lead_accepted', targetType: 'Opportunity', targetId: opportunity.id, req: ctx.req,
    });
  }
  return getWorkspace(ctx, opportunityId);
}

/**
 * Updates the lead after any interaction (logged here or sent through a
 * channel): last interaction, reply state, completed follow-ups, and a
 * forward-only stage move.
 */
async function recordInteraction(ctx, opportunity, {
  direction, summary, advanceTo, occurredAt = new Date(), transaction,
}) {
  const updates = { lastInteractionAt: occurredAt, lastInteractionSummary: String(summary || '').slice(0, 255) };
  if (direction === 'inbound') updates.replyNeededSince = opportunity.replyNeededSince || occurredAt;
  else updates.replyNeededSince = null;
  // The owner reaching out accepts a handoff they hadn't accepted yet.
  if (direction === 'outbound' && opportunity.qualificationStatus === 'assigned' && !opportunity.salesAcceptedAt && opportunity.assignedToUserId === ctx.userId) {
    updates.salesAcceptedAt = occurredAt;
    updates.salesAcceptedByUserId = ctx.userId;
  }
  await opportunity.update(updates, transaction ? { transaction } : undefined);
  if (advanceTo && isForward(opportunity.stage, advanceTo) && opportunity.stage !== 'won') {
    await applyStage(ctx, opportunity, advanceTo, { reason: 'outcome', transaction });
  }
}

/**
 * The quick outcome flow: one call saves what happened, applies its
 * effect (stage, do-not-contact, wrong contact) and schedules the next
 * step. A repeated submit with the same key returns the first result.
 */
async function logOutcome(ctx, opportunityId, input) {
  const channel = CHANNELS.includes(input.channel) ? input.channel : 'call';
  const outcome = input.outcome;
  if (!OUTCOMES[outcome]) throw invalid('Choose what happened');
  const idempotencyKey = input.idempotencyKey ? String(input.idempotencyKey).slice(0, 100) : crypto.randomUUID();
  const existing = await OutreachActivity.findOne({ where: { idempotencyKey } });
  if (existing) return getWorkspace(ctx, opportunityId);

  const note = input.note ? String(input.note).trim().slice(0, 5000) : null;
  assertNoSecrets(note, 'Note');
  const next = parseNextAction(input.nextAction);
  const direction = outcome === 'replied' ? 'inbound' : 'outbound';
  if (input.interestLevel && !INTEREST_LEVELS.includes(input.interestLevel)) throw invalid('Unknown interest level');

  try {
    await sequelize.transaction(async (transaction) => {
      const opportunity = await loadOpportunity(ctx, opportunityId, { transaction, lock: true });
      if (opportunity.doNotContact && direction === 'outbound' && outcome !== 'do_not_contact') {
        throw invalid('This business is marked Do Not Contact. Remove the flag first if they asked to be contacted again.', 409);
      }
      if (direction === 'outbound') await claimForOutreach(ctx, opportunity, { confirmOwner: Boolean(input.confirmOwner), transaction });
      let contact = null;
      if (input.contactId) contact = await Contact.findOne({ where: { id: input.contactId, organizationId: opportunity.organizationId, deletedAt: null }, transaction });

      const dueFollowUp = opportunity.nextActionAt && new Date(opportunity.nextActionAt).getTime() <= Date.now() + 12 * 3600 * 1000;
      if (input.activityId) {
        // The outcome of a call placed through Leadzaro: that call record carries it.
        const call = await OutreachActivity.findOne({
          where: {
            id: input.activityId, opportunityId: opportunity.id, organizationId: ctx.agencyId, channel: 'call', origin: 'platform', outcome: null,
          },
          transaction,
        });
        if (!call) throw invalid('That call already has an outcome, or was not found.', 409);
        await call.update({
          outcome, note, completedFollowUp: Boolean(dueFollowUp), contactId: contact?.id || call.contactId,
        }, { transaction });
      } else await OutreachActivity.create({
        organizationId: ctx.agencyId,
        userId: ctx.userId,
        leadId: opportunity.sourceLeadId || null,
        opportunityId: opportunity.id,
        contactId: contact?.id || null,
        type: {
          email: 'email', call: 'call', in_person: 'visit', linkedin: 'linkedin', sms: 'message', message: 'message', facebook: 'message', instagram: 'message',
        }[channel] || 'other',
        channel,
        direction,
        origin: input.origin === 'external' ? 'external' : 'manual',
        outcome,
        note,
        durationSeconds: Number.isInteger(input.durationSeconds) ? input.durationSeconds : null,
        completedFollowUp: Boolean(dueFollowUp && direction === 'outbound'),
        idempotencyKey,
        occurredAt: new Date(),
      }, { transaction });

      const effect = OUTCOMES[outcome];
      await recordInteraction(ctx, opportunity, {
        direction, summary: `${effect.label} (${channel.replace('_', ' ')})`, advanceTo: effect.advanceTo, transaction,
      });

      if (outcome === 'do_not_contact') {
        await applyDoNotContact(ctx, opportunity, { on: true, reason: note || 'Asked not to be contacted', transaction });
        if (contact) await contact.update({ doNotContact: true }, { transaction });
        return;
      }
      // Not a business we can help: disqualified with its reason, history kept.
      if (outcome === 'not_a_fit') {
        await applyStage(ctx, opportunity, 'lost', {
          lostReason: note || CLOSE_REASONS.not_a_fit, closeReasonCode: 'not_a_fit', reason: 'outcome', transaction,
        });
        return;
      }
      if (outcome === 'wrong_contact' && contact) await contact.update({ archivedAt: new Date(), isPrimary: false }, { transaction });
      // Interest is tracked apart from the stage (ADR 0016): the person's choice wins, else a sensible nudge.
      const nudge = {
        interested: ['unknown', 'cold'].includes(opportunity.interestLevel) ? 'warm' : null,
        meeting_arranged: ['unknown', 'cold'].includes(opportunity.interestLevel) ? 'warm' : null,
        not_interested: 'cold',
      };
      const interest = input.interestLevel || nudge[outcome] || null;
      if (interest && interest !== opportunity.interestLevel) await opportunity.update({ interestLevel: interest }, { transaction });
      let revisit = null;
      if (outcome === 'not_now') {
        const code = CLOSE_REASONS[input.closeReasonCode] ? input.closeReasonCode : 'bad_timing';
        await applyStage(ctx, opportunity, 'nurture', { reason: 'outcome', closeReasonCode: code, transaction });
        revisit = next || { nextActionAt: new Date(Date.now() + 90 * 86400000), nextActionType: 'follow_up', nextActionNote: `Revisit — ${CLOSE_REASONS[code]}` };
      }
      if (outcome === 'not_interested') {
        const code = CLOSE_REASONS[input.closeReasonCode] ? input.closeReasonCode : (input.nurture ? 'bad_timing' : 'not_interested');
        if (input.nurture) {
          await applyStage(ctx, opportunity, 'nurture', { reason: 'outcome', closeReasonCode: code, transaction });
          // A parked deal always has a date to revisit — 90 days unless one was chosen.
          if (!next) revisit = { nextActionAt: new Date(Date.now() + 90 * 86400000), nextActionType: 'follow_up', nextActionNote: `Revisit — ${CLOSE_REASONS[code]}` };
        } else {
          await applyStage(ctx, opportunity, 'lost', {
            lostReason: input.lostReason || CLOSE_REASONS[code], closeReasonCode: code, reason: 'outcome', transaction,
          });
        }
      }
      // They asked for information: a follow-up is set unless one was chosen.
      if (outcome === 'info_requested' && !next) revisit = { nextActionAt: new Date(Date.now() + 2 * 86400000), nextActionType: 'follow_up', nextActionNote: 'Follow up on the information they asked for' };
      if (revisit) await opportunity.update(revisit, { transaction });
      else if (next && opportunity.stage !== 'lost') await opportunity.update(next, { transaction });
      // A message or call with no answer: the follow-up sequence sets the next step (V2 cadence).
      else if (direction === 'outbound' && cadence.TOUCH_OUTCOMES.includes(outcome)) await cadence.afterTouch(ctx, opportunity, { transaction });
      else if (dueFollowUp || ['lost'].includes(opportunity.stage)) await opportunity.update({ nextActionAt: null, nextActionType: null, nextActionNote: null }, { transaction });
    });
  } catch (err) {
    if (isUniqueViolation(err)) return getWorkspace(ctx, opportunityId);
    throw err;
  }
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'outreach.created', targetType: 'Opportunity', targetId: opportunityId, metadata: { channel, outcome }, req: ctx.req,
  });
  if (outcome === 'do_not_contact') {
    await recordAudit({
      organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'sales.do_not_contact_set', targetType: 'Opportunity', targetId: opportunityId, metadata: { reason: note || null, via: 'outcome' }, req: ctx.req,
    });
  }
  // Wrong details from qualification go back to the qualifier (ADR 0016).
  if (outcome === 'wrong_contact' && input.returnToQualification) {
    // eslint-disable-next-line global-require
    await require('./qualificationService').returnForCorrection(ctx, opportunityId, { reason: input.returnReason || note || 'Contact details were wrong' });
  }
  return getWorkspace(ctx, opportunityId);
}

/** A reply that arrived outside Leadzaro (e.g. in the rep's own inbox), logged by hand. */
async function logReply(ctx, opportunityId, { channel, note, idempotencyKey }) {
  return logOutcome(ctx, opportunityId, {
    channel, outcome: 'replied', note, idempotencyKey,
  });
}

async function markReplyHandled(ctx, opportunityId) {
  const opportunity = await loadOpportunity(ctx, opportunityId);
  await opportunity.update({ replyNeededSince: null });
  return getWorkspace(ctx, opportunityId);
}

/** Another deal for the same business (an upsell or a new project). */
async function createAdditionalOpportunity(ctx, opportunityId, { title }) {
  const opportunity = await loadOpportunity(ctx, opportunityId);
  const created = await Opportunity.create({
    organizationId: opportunity.organizationId,
    agencyOrganizationId: ctx.agencyId,
    sourceLeadId: null,
    stage: 'new',
    title: String(title || '').trim().slice(0, 200) || null,
    assignedToUserId: ctx.userId,
    createdByUserId: ctx.userId,
    stageChangedAt: new Date(),
    isTest: opportunity.isTest,
    // A business that asked not to be contacted stays that way for every new deal (ADR 0017).
    doNotContact: opportunity.doNotContact,
    doNotContactAt: opportunity.doNotContactAt,
    doNotContactReason: opportunity.doNotContactReason,
  });
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'opportunity.created', targetType: 'Opportunity', targetId: created.id, metadata: { fromOpportunityId: opportunityId }, req: ctx.req,
  });
  return { opportunityId: created.id };
}

async function assign(ctx, opportunityId, userId) {
  if (userId === ctx.userId && !ctx.can('leads.assign')) {
    await opportunityService.claim(opportunityId, ctx.agencyId, ctx.userId);
  } else {
    if (!ctx.can('leads.assign')) throw invalid('Only a manager can reassign leads', 403);
    const opportunity = await opportunityService.assign(opportunityId, ctx.agencyId, userId);
    if (userId !== ctx.userId) {
      const organization = await Organization.findByPk(opportunity.organizationId, { attributes: ['name'] });
      await notify({
        userId,
        organizationId: ctx.agencyId,
        type: 'lead_assignment',
        title: `${organization?.name || 'A lead'} was assigned to you`,
        body: `${ctx.user?.name || 'A manager'} assigned this lead to you.`,
        data: { opportunityId },
      }).catch(() => null);
    }
  }
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'opportunity.assigned', targetType: 'Opportunity', targetId: opportunityId, metadata: { userId }, req: ctx.req,
  });
  return getWorkspace(ctx, opportunityId);
}

// ---- Guided deal steps (ADR 0016): interest, meeting, pricing.

async function setInterest(ctx, opportunityId, { level }) {
  if (!INTEREST_LEVELS.includes(level)) throw invalid('Choose unknown, cold, warm or hot.');
  const opportunity = await loadOpportunity(ctx, opportunityId);
  if (opportunity.interestLevel !== level) {
    await opportunity.update({ interestLevel: level });
    await recordAudit({
      organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'sales.interest_changed', targetType: 'Opportunity', targetId: opportunityId, metadata: { level }, req: ctx.req,
    });
  }
  return getWorkspace(ctx, opportunityId);
}

const MEETING_STATUSES = ['scheduled', 'rescheduled', 'held', 'no_show', 'canceled'];
const MEETING_METHODS = { phone: 'Phone call', video: 'Video call', in_person: 'In person' };
const METHOD_CHANNEL = { phone: 'call', video: 'other', in_person: 'in_person' };

/**
 * Records a meeting: scheduled, rescheduled, held (with what was agreed),
 * no-show or canceled. This records it in Leadzaro only — no calendar
 * invitation is sent. Booking counts once as a meeting booked.
 */
async function saveMeeting(ctx, opportunityId, input) {
  const { status } = input;
  if (!MEETING_STATUSES.includes(status)) throw invalid('Choose what happened with the meeting.');
  const method = MEETING_METHODS[input.method] ? input.method : 'phone';
  const at = input.at ? new Date(input.at) : null;
  const booking = ['scheduled', 'rescheduled'].includes(status);
  if (booking && (!at || Number.isNaN(at.getTime()))) throw invalid('Choose the meeting date and time.');
  const notes = input.notes ? String(input.notes).trim().slice(0, 2000) : null;
  const outcome = input.outcome ? String(input.outcome).trim().slice(0, 2000) : null;
  assertNoSecrets(notes, 'Meeting notes');
  assertNoSecrets(outcome, 'Meeting outcome');
  if (status === 'held' && !outcome) throw invalid('Summarize what was agreed in the meeting.');
  const next = parseNextAction(input.nextAction);
  const idempotencyKey = input.idempotencyKey ? String(input.idempotencyKey).slice(0, 100) : crypto.randomUUID();
  if (await OutreachActivity.findOne({ where: { idempotencyKey } })) return getWorkspace(ctx, opportunityId);

  try {
    await sequelize.transaction(async (transaction) => {
      const opportunity = await loadOpportunity(ctx, opportunityId, { transaction, lock: true });
      if (opportunity.doNotContact && booking) throw invalid('This business is marked Do Not Contact.', 409);
      if (['won', 'lost'].includes(opportunity.stage)) throw invalid('This deal is closed.', 409);
      if (!opportunity.assignedToUserId) await opportunity.update({ assignedToUserId: ctx.userId }, { transaction });
      const prev = opportunity.meeting || {};
      const wasBooked = ['scheduled', 'rescheduled'].includes(prev.status);
      await opportunity.update({
        meeting: {
          status,
          method,
          methodLabel: MEETING_METHODS[method],
          at: at ? at.toISOString() : prev.at || null,
          notes: notes ?? prev.notes ?? null,
          outcome: status === 'held' ? outcome : (prev.outcome || null),
          updatedAt: new Date().toISOString(),
          updatedBy: ctx.userId,
          history: [...(prev.history || []), ...(prev.status ? [{ status: prev.status, at: prev.at, updatedAt: prev.updatedAt }] : [])].slice(-10),
        },
      }, { transaction });

      const whenText = at ? at.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: ctx.timezone || 'America/New_York' }) : '';
      const summaries = {
        scheduled: `Meeting booked for ${whenText} (${MEETING_METHODS[method]})`,
        rescheduled: `Meeting moved to ${whenText} (${MEETING_METHODS[method]})`,
        held: 'Meeting held',
        no_show: 'Meeting — they didn’t show',
        canceled: 'Meeting canceled',
      };
      const activityOutcome = {
        scheduled: wasBooked ? null : 'meeting_arranged', rescheduled: wasBooked ? null : 'meeting_arranged', held: 'connected', no_show: 'no_answer', canceled: null,
      }[status];
      await OutreachActivity.create({
        organizationId: ctx.agencyId,
        userId: ctx.userId,
        leadId: opportunity.sourceLeadId || null,
        opportunityId: opportunity.id,
        type: { call: 'call', in_person: 'visit' }[METHOD_CHANNEL[method]] || 'other',
        channel: METHOD_CHANNEL[method],
        direction: 'outbound',
        origin: 'manual',
        outcome: activityOutcome,
        note: [summaries[status], status === 'held' ? outcome : notes, booking ? 'Recorded in Leadzaro — no calendar invitation was sent.' : null].filter(Boolean).join('\n'),
        idempotencyKey,
        occurredAt: new Date(),
      }, { transaction });
      if (status === 'held' || booking) {
        await recordInteraction(ctx, opportunity, {
          direction: 'outbound', summary: summaries[status], advanceTo: 'proposal', transaction,
        });
      }
      if (booking && ['unknown', 'cold'].includes(opportunity.interestLevel)) await opportunity.update({ interestLevel: 'warm' }, { transaction });
      if (input.need !== undefined) {
        const need = String(input.need || '').trim().slice(0, 2000);
        assertNoSecrets(need, 'Their need');
        if (need) await opportunity.update({ qualNeed: need }, { transaction });
      }
      if (booking) {
        await opportunity.update({ nextActionAt: at, nextActionType: 'meeting', nextActionNote: `${MEETING_METHODS[method]} meeting` }, { transaction });
      } else if (next) {
        await opportunity.update(next, { transaction });
      } else if (opportunity.nextActionType === 'meeting') {
        await opportunity.update({ nextActionAt: null, nextActionType: null, nextActionNote: null }, { transaction });
      }
    });
  } catch (err) {
    if (isUniqueViolation(err)) return getWorkspace(ctx, opportunityId);
    throw err;
  }
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'sales.meeting_recorded', targetType: 'Opportunity', targetId: opportunityId, metadata: { status, method }, req: ctx.req,
  });
  return getWorkspace(ctx, opportunityId);
}

function cents(value, label) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 100000000) throw invalid(`${label} must be a dollar amount`);
  return n;
}

/**
 * The pricing for this deal: service, scope, setup and recurring price,
 * and the message. Saving keeps a draft; "mark sent" records once that the
 * pricing went out and sets the follow-up. Never creates a charge.
 */
async function saveProposal(ctx, opportunityId, input) {
  const service = String(input.service ?? '').trim().slice(0, 200);
  const scope = String(input.scope ?? '').trim().slice(0, 2000);
  const message = String(input.message ?? '').trim().slice(0, 5000);
  assertNoSecrets(service, 'Service');
  assertNoSecrets(scope, 'Scope');
  assertNoSecrets(message, 'Pricing message');
  const setupCents = cents(input.setupCents, 'Setup price');
  const recurringCents = cents(input.recurringCents, 'Recurring price');
  const interval = input.interval === 'year' ? 'year' : 'month';
  const markSent = Boolean(input.markSent);
  if (markSent && !service) throw invalid('Name the service you priced.');
  if (markSent && setupCents === null && recurringCents === null) throw invalid('Add a setup or recurring price.');
  const followUp = markSent ? parseNextAction({ at: input.followUpAt, type: 'follow_up', note: 'Follow up on the pricing' }) : null;
  if (markSent && !followUp) throw invalid('Pick when to follow up on the pricing.');
  const sentVia = ['email', 'call', 'in_person', 'sms', 'other'].includes(input.sentVia) ? input.sentVia : 'other';

  await sequelize.transaction(async (transaction) => {
    const opportunity = await loadOpportunity(ctx, opportunityId, { transaction, lock: true });
    if (['won', 'lost'].includes(opportunity.stage)) throw invalid('This deal is closed.', 409);
    if (markSent && opportunity.doNotContact) throw invalid('This business is marked Do Not Contact.', 409);
    const prev = opportunity.proposal || {};
    const alreadySent = Boolean(prev.sentAt);
    const proposal = {
      ...prev, service: service || null, scope: scope || null, setupCents, recurringCents, interval, message: message || null, updatedAt: new Date().toISOString(), updatedBy: ctx.userId,
    };
    if (markSent && !alreadySent) {
      proposal.sentAt = new Date().toISOString();
      proposal.sentVia = sentVia;
      proposal.sentBy = ctx.userId;
    }
    if (markSent) proposal.followUpAt = followUp.nextActionAt.toISOString();
    const updates = { proposal };
    if (service && !opportunity.qualService) updates.qualService = service;
    if (!opportunity.valueCents && (setupCents || recurringCents)) updates.valueCents = (setupCents || 0) + (recurringCents || 0) * (interval === 'year' ? 1 : 12);
    await opportunity.update(updates, { transaction });
    if (markSent && !alreadySent) {
      const price = [setupCents ? `${formatMoney(setupCents)} setup` : null, recurringCents ? `${formatMoney(recurringCents)}/${interval}` : null].filter(Boolean).join(' + ');
      // An email sent from Leadzaro is already in the history; only log sends made elsewhere.
      if (!input.sentThroughLeadzaro) {
        await OutreachActivity.create({
          organizationId: ctx.agencyId,
          userId: ctx.userId,
          leadId: opportunity.sourceLeadId || null,
          opportunityId: opportunity.id,
          type: {
            email: 'email', call: 'call', in_person: 'visit', sms: 'message',
          }[sentVia] || 'other',
          channel: sentVia,
          direction: 'outbound',
          origin: 'external',
          outcome: null,
          note: `Pricing sent (recorded by ${ctx.user?.name || 'the salesperson'}): ${service} — ${price}`,
          occurredAt: new Date(),
        }, { transaction });
      }
      await recordInteraction(ctx, opportunity, {
        direction: 'outbound', summary: `Pricing sent — ${price}`, advanceTo: 'proposal', transaction,
      });
    }
    if (followUp) await opportunity.update(followUp, { transaction });
  });
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: markSent ? 'sales.pricing_sent' : 'sales.pricing_saved', targetType: 'Opportunity', targetId: opportunityId, req: ctx.req,
  });
  return getWorkspace(ctx, opportunityId);
}

module.exports = {
  setInterest,
  saveMeeting,
  saveProposal,
  getWorkspace,
  updateBusiness,
  updateDeal,
  addContact,
  updateContact,
  addNote,
  setNextAction,
  applyStage,
  changeStage,
  updateQualification,
  claimForOutreach,
  setDoNotContact,
  applyDoNotContact,
  acceptLead,
  logOutcome,
  logReply,
  markReplyHandled,
  recordInteraction,
  createAdditionalOpportunity,
  assign,
  loadOpportunity,
  recommend,
  OPEN_REQUEST,
};
