'use strict';

const router = require('express').Router();
const { authenticate } = require('../../middleware/auth');
const {
  resolveContext, requirePermission, requireAnyPermission, requireEmployeeMembership,
} = require('../../core/authorization/context');
const { success, error } = require('../../utils/response');
const { OrganizationMembership, Organization, User } = require('../../models');
const { context } = require('./salesCommon');
const opportunityService = require('../crm/opportunityService');
const workspace = require('./workspaceService');
const intake = require('./leadIntakeService');
const leadList = require('./leadListService');
const today = require('./todayService');
const outreach = require('./outreachService');
const templates = require('./templateService');
const channels = require('./channelService');
const stripe = require('./stripeService');
const paymentRequests = require('./paymentRequestService');
const paymentEvents = require('./paymentEventsService');
const handoff = require('./handoffService');
const reports = require('./reportService');
const funnel = require('./funnelService');
const contactDiscovery = require('./contactDiscoveryService');
const introEmail = require('./introEmailService');
const qualification = require('./qualificationService');
const closing = require('./closingService');
const onboarding = require('./onboardingService');
const kickoff = require('../kickoff/kickoffService');
const workSessions = require('./workSessionService');
const teamWork = require('./teamWorkService');
const myWork = require('./myWorkService');
const chainFilter = require('./chainFilterService');
const { discoveryLimiter } = require('../../middleware/rateLimiter');
const contactPoints = require('../research/contactPointService');
const research = require('../research/researchService');
const usage = require('../../core/usage/usageService');
const discovery = require('../research/discoveryService');
const findings = require('../research/findingsService');
const analysis = require('../research/analysisService');
const brands = require('../brands/brandService');
const aiDraft = require('./aiDraftService');
const session = require('./sessionService');
const gmailSync = require('../inbox/gmailSyncService');

/**
 * Sales workflow API (ADR 0011), mounted at /api/v1/sales. Every route
 * past the Twilio callbacks requires an agency employee membership plus
 * the named permission; services re-check finer rules (shared templates,
 * custom offers, team scope, reassignment).
 */

const PASSTHROUGH = ['existing', 'existingOpportunityId', 'possibleDuplicates', 'matches', 'candidates', 'unresolved', 'activityId', 'code', 'owner', 'missing', 'previous', 'field', 'fields', 'step'];

function handle(fn) {
  return async (req, res, next) => {
    try {
      const data = await fn(context(req), req);
      return success(res, data ?? {});
    } catch (err) {
      if (!err.statusCode) return next(err);
      const body = { success: false, message: err.message };
      for (const key of PASSTHROUGH) if (err[key] !== undefined) body[key] = err[key];
      return res.status(err.statusCode).json(body);
    }
  };
}

// ---- Twilio callbacks (public, signature-verified). Always answer 200 with
// empty TwiML so Twilio does not retry or reply on our behalf.
function twilioCallback(path, fn) {
  router.post(path, async (req, res) => {
    const fullPath = `/api/v1/sales${path}`;
    if (!channels.verifyTwilioSignature(fullPath, req.body || {}, req.headers['x-twilio-signature'])) {
      return error(res, 'Invalid signature', 403);
    }
    try {
      await fn(req.body || {});
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[sales] Twilio callback ${path} failed:`, err.message);
    }
    res.type('text/xml').send('<Response></Response>');
  });
}
twilioCallback('/webhooks/twilio/status', outreach.handleTwilioStatus);
twilioCallback('/webhooks/twilio/inbound', outreach.handleTwilioInbound);

router.use(authenticate, resolveContext(), requireEmployeeMembership());

const read = requirePermission('leads.read');
const update = requirePermission('leads.update');
const pipeline = requirePermission('crm.manage_pipeline');
const pay = requirePermission('payments.create');

// ---- Today, queue, goals
router.get('/today', read, handle((ctx, req) => today.getToday(ctx, req.query)));
router.get('/queue', read, handle((ctx, req) => today.getQueue(ctx, req.query)));
router.get('/goals', read, handle((ctx) => today.listGoals(ctx)));
router.put('/goals', read, handle((ctx, req) => today.setGoal(ctx, req.body || {})));
router.get('/team', read, handle(async (ctx) => {
  const memberships = await OrganizationMembership.findAll({
    where: {
      organizationId: ctx.agencyId, membershipType: 'employee', status: 'active', deletedAt: null,
    },
    include: [{ model: User, as: 'user', attributes: ['id', 'name', 'email'] }],
  });
  return { members: memberships.filter((m) => m.user).map((m) => ({ id: m.user.id, name: m.user.name, email: m.user.email })).sort((a, b) => a.name.localeCompare(b.name)) };
}));

// ---- Leads
router.get('/leads', read, handle((ctx, req) => leadList.listLeads(ctx, req.query)));
router.get('/leads/stage-counts', read, handle((ctx, req) => reports.stageCounts(ctx, { mine: req.query.owner === 'me' })));
router.post('/leads', requirePermission('leads.save'), handle((ctx, req) => intake.createLead(ctx, req.body || {})));
router.get('/leads/contact-status', requireAnyPermission(['leads.read', 'qualification.work']), handle((ctx, req) => contactDiscovery.statusForLeads(ctx, req.query.ids)));
router.get('/leads/resolve-saved/:savedLeadId', read, handle((ctx, req) => intake.resolveSavedLead(ctx, req.params.savedLeadId)));
router.get('/leads/:id', read, handle((ctx, req) => workspace.getWorkspace(ctx, req.params.id)));
router.patch('/leads/:id/business', update, handle((ctx, req) => workspace.updateBusiness(ctx, req.params.id, req.body || {})));
router.patch('/leads/:id/deal', pipeline, handle((ctx, req) => workspace.updateDeal(ctx, req.params.id, req.body || {})));
router.post('/leads/:id/contacts', update, handle((ctx, req) => workspace.addContact(ctx, req.params.id, req.body || {})));
router.patch('/leads/:id/contacts/:contactId', update, handle((ctx, req) => workspace.updateContact(ctx, req.params.id, req.params.contactId, req.body || {})));
router.post('/leads/:id/notes', requirePermission('notes.create'), handle((ctx, req) => workspace.addNote(ctx, req.params.id, req.body?.content)));
router.put('/leads/:id/next-action', update, handle((ctx, req) => workspace.setNextAction(ctx, req.params.id, req.body || {})));
router.put('/leads/:id/stage', pipeline, handle((ctx, req) => workspace.changeStage(ctx, req.params.id, req.body || {})));
router.patch('/leads/:id/qualification', update, handle((ctx, req) => workspace.updateQualification(ctx, req.params.id, req.body || {})));
router.put('/leads/:id/do-not-contact', update, handle((ctx, req) => workspace.setDoNotContact(ctx, req.params.id, req.body || {})));
router.post('/leads/:id/outcomes', requirePermission('outreach.create'), handle((ctx, req) => workspace.logOutcome(ctx, req.params.id, req.body || {})));
router.post('/leads/:id/replies', requirePermission('outreach.create'), handle((ctx, req) => workspace.logReply(ctx, req.params.id, req.body || {})));
router.post('/leads/:id/reply-handled', requirePermission('outreach.create'), handle((ctx, req) => workspace.markReplyHandled(ctx, req.params.id)));

// Outreach session (V2 Phase 3): the next ready business, claimed for me.
const sessionAccess = requirePermission('outreach.create');
router.get('/session', sessionAccess, handle((ctx) => session.status(ctx)));
router.post('/session/next', sessionAccess, handle((ctx, req) => session.next(ctx, req.body || {})));
router.post('/session/:id/release', sessionAccess, handle((ctx, req) => session.release(ctx, req.params.id)));
router.post('/session/:id/back-to-outreach', sessionAccess, handle((ctx, req) => session.backToOutreach(ctx, req.params.id)));
router.post('/session/:id/needs-research', sessionAccess, handle((ctx, req) => session.needsResearch(ctx, req.params.id, req.body || {})));

// Inbox (V2 Phase 4): check my own mailbox for replies now; a suggested answer to the latest reply.
router.post('/inbox/sync', requirePermission('outreach.read'), discoveryLimiter, handle((ctx) => gmailSync.syncMine(ctx)));
// The next follow-up in the sequence, drafted for each channel (V2 cadence). Never sends.
router.post('/leads/:id/draft-follow-up', requirePermission('outreach.create'), discoveryLimiter, handle((ctx, req) => aiDraft.draftFollowUp(ctx, req.params.id, req.body || {})));
router.post('/leads/:id/suggest-reply', requirePermission('outreach.create'), discoveryLimiter, handle((ctx, req) => aiDraft.suggestReply(ctx, req.params.id)));
router.post('/leads/:id/assign', requirePermission('leads.save'), read, handle((ctx, req) => workspace.assign(ctx, req.params.id, req.body?.userId)));
router.post('/leads/:id/archive', requireAnyPermission(['leads.archive', 'crm.manage_pipeline']), handle(async (ctx, req) => {
  await opportunityService.archive(req.params.id, ctx.agencyId);
  return workspace.getWorkspace(ctx, req.params.id);
}));
router.post('/leads/:id/restore', requireAnyPermission(['leads.archive', 'crm.manage_pipeline']), handle(async (ctx, req) => {
  await opportunityService.restore(req.params.id, ctx.agencyId);
  return workspace.getWorkspace(ctx, req.params.id);
}));
router.post('/leads/:id/opportunities', requirePermission('leads.save'), read, handle((ctx, req) => workspace.createAdditionalOpportunity(ctx, req.params.id, req.body || {})));

// ---- Contact research and the introduction email (ADR 0014)
router.post('/leads/:id/discover-email', discoveryLimiter, update, handle((ctx, req) => contactDiscovery.requestForLead(ctx, req.params.id, { force: Boolean(req.body?.force) })));
router.put('/leads/:id/contact-research', update, handle((ctx, req) => contactDiscovery.updateResearch(ctx, req.params.id, req.body || {})));

// ---- Contact methods found by research, with confidence (V2, ADR 0019). Access is checked again per lead.
const contactRead = requireAnyPermission(['leads.read', 'qualification.work']);
const contactWrite = requireAnyPermission(['leads.update', 'qualification.work']);
router.get('/leads/:id/contact-points', contactRead, handle(async (ctx, req) => {
  const opportunity = await qualification.assertLeadAccess(ctx, req.params.id);
  return { ...(await contactPoints.listForLead(ctx, req.params.id)), research: await research.latestRun(opportunity.organizationId) };
}));
router.post('/leads/:id/contact-points', contactWrite, handle(async (ctx, req) => {
  await qualification.assertLeadAccess(ctx, req.params.id, { write: true });
  return contactPoints.addByHand(ctx, req.params.id, req.body || {});
}));
router.post('/leads/:id/contact-points/paste', contactWrite, handle(async (ctx, req) => {
  await qualification.assertLeadAccess(ctx, req.params.id, { write: true });
  return contactPoints.pasteText(ctx, req.params.id, req.body || {});
}));
router.post('/leads/:id/contact-points/:pointId/:action', contactWrite, handle(async (ctx, req) => {
  await qualification.assertLeadAccess(ctx, req.params.id, { write: true });
  return contactPoints.reviewPoint(ctx, req.params.id, req.params.pointId, req.params.action);
}));

// ---- Opportunities seen at a business (V2 Findings), same access rules as contact methods.
router.get('/leads/:id/findings', contactRead, handle(async (ctx, req) => {
  await qualification.assertLeadAccess(ctx, req.params.id);
  return findings.listForLead(ctx, req.params.id);
}));
router.post('/leads/:id/findings', contactWrite, handle(async (ctx, req) => {
  await qualification.assertLeadAccess(ctx, req.params.id, { write: true });
  return findings.addByHand(ctx, req.params.id, req.body || {});
}));
// Re-runs the AI explanation (paid, small): e.g. after the brand changed or a teammate added an observation.
router.post('/leads/:id/findings/analyze', contactWrite, discoveryLimiter, handle(async (ctx, req) => {
  const opportunity = await qualification.assertLeadAccess(ctx, req.params.id, { write: true });
  const organization = await Organization.findByPk(opportunity.organizationId);
  const res = await analysis.analyze(organization, { agencyId: ctx.agencyId, userId: ctx.userId });
  return { ...(await findings.listForLead(ctx, req.params.id)), analysis: { ok: res.ok, reason: res.reason || null } };
}));
router.post('/leads/:id/findings/:findingId/:action', contactWrite, handle(async (ctx, req) => {
  await qualification.assertLeadAccess(ctx, req.params.id, { write: true });
  return findings.reviewFinding(ctx, req.params.id, req.params.findingId, req.params.action);
}));

// ---- Brands (V2): anyone working leads can see them; admins edit them.
router.get('/brands', requireAnyPermission(['leads.read', 'outreach.read', 'qualification.work', 'workspace.manage']), handle((ctx) => brands.list(ctx)));
router.post('/brands', requirePermission('workspace.manage'), handle((ctx, req) => brands.create(ctx, req.body || {})));
router.put('/brands/:brandId', requirePermission('workspace.manage'), handle((ctx, req) => brands.update(ctx, req.params.brandId, req.body || {})));
router.put('/leads/:id/brand', requireAnyPermission(['leads.update', 'outreach.create']), handle(async (ctx, req) => {
  await qualification.assertLeadAccess(ctx, req.params.id, { write: true });
  return brands.setLeadBrand(ctx, req.params.id, (req.body || {}).brandId);
}));
router.get('/research/usage', requirePermission('integrations.manage'), handle((ctx) => usage.monthSummary(ctx.agencyId)));

// ---- Saved searches and "not a fit" on search results (V2)
const searching = requirePermission('leads.search');
router.get('/searches', searching, handle((ctx) => discovery.listSearches(ctx)));
router.post('/searches', searching, handle((ctx, req) => discovery.saveSearch(ctx, req.body || {})));
router.delete('/searches/:id', searching, handle((ctx, req) => discovery.deleteSearch(ctx, req.params.id)));
router.post('/search-results/:placeId/dismiss', searching, handle((ctx, req) => discovery.dismissPlace(ctx, req.params.placeId, { undo: Boolean(req.body?.undo) })));
router.put('/leads/:id/outreach-reason', update, handle((ctx, req) => introEmail.updateReason(ctx, req.params.id, req.body || {})));
router.post('/leads/:id/outreach-reason/notes', update, handle(async (ctx, req) => {
  await introEmail.addReasonNote(ctx, req.params.id, req.body || {});
  return workspace.getWorkspace(ctx, req.params.id);
}));
// Sales accepting a qualifier's handoff (ADR 0017).
router.post('/leads/:id/accept', requirePermission('outreach.create'), handle((ctx, req) => workspace.acceptLead(ctx, req.params.id)));
// AI drafts when AI is on and the user can send outreach; the standard template otherwise (V2).
// The reasons a message can be built around, and the one in use (ADR 0022). Picking one goes through the draft calls.
router.get('/leads/:id/reasons', requirePermission('outreach.read'), handle((ctx, req) => aiDraft.reasonsForLead(ctx, req.params.id, { followUp: req.query.for === 'follow-up' })));
router.post('/leads/:id/draft-intro', requirePermission('outreach.read'), handle((ctx, req) => aiDraft.draft(ctx, req.params.id, req.body || {})));
router.put('/leads/:id/email-draft', requirePermission('outreach.create'), handle((ctx, req) => introEmail.saveDraft(ctx, req.params.id, req.body || {})));

// ---- Outreach from the workspace
router.post('/leads/:id/render', requirePermission('outreach.read'), handle((ctx, req) => templates.render(ctx, req.params.id, req.body || {})));
router.post('/leads/:id/send', requirePermission('outreach.send'), handle((ctx, req) => outreach.send(ctx, req.params.id, req.body || {})));
router.post('/leads/:id/calls', requirePermission('outreach.send'), handle((ctx, req) => outreach.startCall(ctx, req.params.id, req.body || {})));
router.post('/leads/:id/calls/:activityId/outcome', requirePermission('outreach.create'), handle((ctx, req) => outreach.completeCall(ctx, req.params.id, req.params.activityId, req.body || {})));

// ---- Payments for a lead
router.get('/leads/:id/payment-requests', read, handle((ctx, req) => paymentRequests.listForOpportunity(ctx, req.params.id)));
router.post('/leads/:id/payment-requests', pay, handle((ctx, req) => paymentRequests.createRequest(ctx, req.params.id, req.body || {})));
router.post('/payment-requests/:requestId/sent', pay, handle((ctx, req) => paymentRequests.markSent(ctx, req.params.requestId, req.body?.via)));
router.post('/payment-requests/:requestId/deactivate', pay, handle((ctx, req) => paymentRequests.deactivate(ctx, req.params.requestId)));
router.post('/payment-requests/:requestId/regenerate', pay, handle((ctx, req) => paymentRequests.regenerate(ctx, req.params.requestId, req.body?.idempotencyKey)));
router.post('/payment-requests/:requestId/refresh', pay, handle((ctx, req) => paymentRequests.refresh(ctx, req.params.requestId)));
router.post('/payment-requests/:requestId/simulate-payment', pay, handle((ctx, req) => paymentRequests.simulatePayment(ctx, req.params.requestId)));
router.post('/leads/:id/manual-payments', requirePermission('payments.record_manual'), handle((ctx, req) => paymentEvents.recordManualPayment(ctx, req.params.id, req.body || {})));

// ---- Handoff
router.get('/leads/:id/handoff', read, handle((ctx, req) => handoff.getForOpportunity(ctx.agencyId, req.params.id)));
router.put('/leads/:id/handoff', update, handle((ctx, req) => handoff.update(ctx, req.params.id, req.body || {})));
router.post('/leads/:id/handoff/complete', update, handle((ctx, req) => handoff.update(ctx, req.params.id, req.body || {}, { complete: true })));
router.post('/leads/:id/handoff/retry', update, handle((ctx, req) => handoff.retry(ctx, req.params.id)));

// ---- Stripe
router.get('/stripe/status', read, handle(() => stripe.getStatus()));
router.get('/stripe/catalog', pay, handle(() => stripe.getCatalog()));
router.post('/stripe/catalog/refresh', pay, handle(() => {
  stripe.clearCatalogCache();
  return stripe.getCatalog();
}));
router.get('/stripe/customers', pay, handle((ctx, req) => stripe.searchCustomers(ctx, req.query.q)));
router.get('/stripe/client-matches', pay, handle((ctx, req) => stripe.matchClients(ctx, { refresh: req.query.refresh === '1' })));
const billingRead = requireAnyPermission(['leads.read', 'projects.view']);
router.get('/businesses/:organizationId/stripe', billingRead, handle((ctx, req) => stripe.describeLink(ctx.agencyId, req.params.organizationId)));
router.get('/businesses/:organizationId/stripe/suggestions', pay, handle((ctx, req) => stripe.suggestCustomers(ctx, req.params.organizationId)));
router.post('/businesses/:organizationId/stripe/link', pay, handle((ctx, req) => stripe.linkCustomer(ctx, req.params.organizationId, req.body?.stripeCustomerId)));
router.delete('/businesses/:organizationId/stripe/link', pay, handle((ctx, req) => stripe.unlinkCustomer(ctx, req.params.organizationId)));
router.post('/businesses/:organizationId/stripe/customer', pay, handle((ctx, req) => stripe.createCustomer(ctx, req.params.organizationId, req.body || {})));
router.patch('/businesses/:organizationId/stripe/customer', pay, handle((ctx, req) => stripe.updateCustomer(ctx, req.params.organizationId, req.body || {})));
router.get('/businesses/:organizationId/billing', billingRead, handle((ctx, req) => stripe.billingSummary(ctx, req.params.organizationId, { live: req.query.live === '1' })));

// ---- Conversations, channels, templates
router.get('/conversations', requirePermission('outreach.read'), handle((ctx, req) => outreach.listConversations(ctx, req.query)));
router.get('/channels', read, handle((ctx) => channels.channelStatus(ctx)));
router.put('/me/phone', requirePermission('profile.manage'), handle((ctx, req) => outreach.setMyPhone(ctx, req.body?.phone)));
router.get('/templates', requirePermission('outreach.read'), handle((ctx, req) => templates.list(ctx, req.query)));
router.get('/templates/placeholders', requirePermission('outreach.read'), handle(() => templates.PLACEHOLDERS));
router.post('/templates', requirePermission('outreach.create'), handle((ctx, req) => templates.create(ctx, req.body || {})));
router.patch('/templates/:templateId', requirePermission('outreach.create'), handle((ctx, req) => templates.update(ctx, req.params.templateId, req.body || {})));
router.post('/templates/:templateId/copy', requirePermission('outreach.create'), handle((ctx, req) => templates.copyToPersonal(ctx, req.params.templateId)));
router.post('/templates/preview', requirePermission('outreach.read'), handle((ctx, req) => templates.render(ctx, req.body?.opportunityId || null, req.body || {})));

// ---- Reports
router.get('/reports', read, handle((ctx, req) => reports.getReport(ctx, req.query)));
// The outreach funnel with costs (V2 Phase 5): team-level numbers, for managers.
// The learning loop (V2 Phase 5): a sent message that worked becomes an approved example for the brand's AI drafts.
router.post('/leads/:id/activities/:activityId/save-example', requirePermission('workspace.manage'), handle((ctx, req) => brands.saveExample(ctx, req.params.id, req.params.activityId)));
router.get('/reports/funnel', requireAnyPermission(['sales.view_team', 'dashboard.view']), handle((ctx, req) => funnel.funnel(ctx, req.query)));

// ---- Guided workflow (ADR 0016)
// My Work: every employee; the service builds only the sections their permissions allow.
router.get('/my-work', handle((ctx, req) => myWork.getMyWork(ctx, req.query)));

// Qualification. Qualifiers reach only their own research (checked in the service).
const qualifyRead = requireAnyPermission(['qualification.work', 'leads.read']);
const qualifyWrite = requireAnyPermission(['qualification.work', 'leads.assign']);
// Qualifying a search result: nothing is saved until it's complete (or deliberately parked).
const qualify = requirePermission('qualification.work');
router.get('/qualification-setup', qualify, handle((ctx) => qualification.setup(ctx)));
router.post('/qualification', qualify, requirePermission('leads.save'), handle((ctx, req) => qualification.createQualified(ctx, req.body || {})));
// Is this business already in Leadzaro? Read-only, within the caller's agency.
router.post('/qualification/check', qualify, handle((ctx, req) => qualification.checkExisting(ctx, req.body || {})));
// Saved progress (ADR 0017): the caller's own research that isn't decided yet.
router.get('/qualification/drafts', qualify, handle(async (ctx) => ({ items: await qualification.myDrafts(ctx) })));
router.get('/qualification/drafts/:key', qualify, handle((ctx, req) => qualification.getDraft(ctx, req.params.key)));
router.put('/qualification/drafts/:key', qualify, handle((ctx, req) => qualification.saveDraft(ctx, req.params.key, req.body || {})));
router.delete('/qualification/drafts/:key', qualify, handle((ctx, req) => qualification.release(ctx, req.params.key)));
router.post('/qualification/claim', qualify, handle((ctx, req) => qualification.claim(ctx, req.body || {})));
router.delete('/qualification/claim/:placeId', qualify, handle((ctx, req) => qualification.release(ctx, req.params.placeId)));
router.get('/qualification/:id', qualifyRead, handle((ctx, req) => qualification.getQualification(ctx, req.params.id)));
router.put('/qualification/:id', qualifyWrite, handle((ctx, req) => qualification.saveResearch(ctx, req.params.id, req.body || {})));
router.put('/qualification/:id/status', qualifyWrite, handle((ctx, req) => qualification.setStatus(ctx, req.params.id, req.body || {})));
router.post('/qualification/:id/complete', qualifyWrite, handle((ctx, req) => qualification.complete(ctx, req.params.id, req.body || {})));
// A manager settles a possible duplicate (checked again in the service).
router.post('/qualification/:id/review', requireAnyPermission(['leads.assign', 'team.review_work']), handle((ctx, req) => qualification.resolveReview(ctx, req.params.id, req.body || {})));
router.post('/qualification/:id/discover-email', discoveryLimiter, qualifyWrite, handle(async (ctx, req) => {
  await qualification.getQualification(ctx, req.params.id);
  await contactDiscovery.requestForLead(ctx, req.params.id, { force: Boolean(req.body?.force) });
  return qualification.getQualification(ctx, req.params.id);
}));
router.post('/leads/:id/return-to-qualifier', requirePermission('outreach.create'), handle((ctx, req) => qualification.returnForCorrection(ctx, req.params.id, req.body || {})));

// Chain filter for searches (ADR 0017): anyone who searches sees it; who can change what is checked in the service.
const filters = requireAnyPermission(['qualification.work', 'leads.search', 'leads.assign', 'workspace.manage']);
router.get('/chain-filter', filters, handle((ctx) => chainFilter.getSettings(ctx)));
router.put('/chain-filter/brands', filters, handle((ctx, req) => chainFilter.updateBrands(ctx, req.body || {})));
router.post('/chain-filter/allowed-places', filters, handle((ctx, req) => chainFilter.allowPlace(ctx, req.body || {})));
router.delete('/chain-filter/allowed-places/:placeId', filters, handle((ctx, req) => chainFilter.removeAllowedPlace(ctx, req.params.placeId)));

// Deal steps: interest, meeting, pricing.
router.put('/leads/:id/interest', update, handle((ctx, req) => workspace.setInterest(ctx, req.params.id, req.body || {})));
router.put('/leads/:id/meeting', requirePermission('outreach.create'), handle((ctx, req) => workspace.saveMeeting(ctx, req.params.id, req.body || {})));
router.put('/leads/:id/proposal', update, handle((ctx, req) => workspace.saveProposal(ctx, req.params.id, req.body || {})));

// Closing approval: sales submits, an approver converts.
const approver = requirePermission('sales.approve_close');
router.post('/leads/:id/closing/submit', requirePermission('outreach.create'), handle(async (ctx, req) => {
  await closing.submit(ctx, req.params.id, req.body || {});
  return workspace.getWorkspace(ctx, req.params.id);
}));
router.get('/closings', approver, handle((ctx) => closing.pending(ctx)));
router.post('/leads/:id/closing/approve', approver, handle((ctx, req) => closing.approve(ctx, req.params.id, req.body || {})));
router.post('/leads/:id/closing/return', approver, handle((ctx, req) => closing.returnToSales(ctx, req.params.id, req.body || {})));

// Client onboarding: the assigned client manager (or an admin).
const onboard = requirePermission('clients.onboard');
router.get('/onboarding/:id', onboard, handle((ctx, req) => onboarding.getOnboarding(ctx, req.params.id)));
router.put('/onboarding/:id', onboard, handle((ctx, req) => onboarding.save(ctx, req.params.id, req.body || {})));
router.post('/onboarding/:id/complete', onboard, handle((ctx, req) => onboarding.save(ctx, req.params.id, req.body || {}, { complete: true })));

// Online project kickoff (ADR 0018): the client's own intake, files, and
// payment and project status, plus a personalized kickoff link for a lead.
router.get('/leads/:id/kickoff', requireAnyPermission(['leads.read', 'clients.onboard']), handle((ctx, req) => kickoff.adminView(ctx, req.params.id)));
router.post('/leads/:id/kickoff-invitation', pay, handle((ctx, req) => kickoff.createInvitation(ctx, req.params.id)));
router.put('/leads/:id/kickoff/work-status', requireAnyPermission(['clients.onboard', 'sales.approve_close']), handle((ctx, req) => kickoff.setWorkStatus(ctx, req.params.id, req.body?.workStatus)));

// Work time: each person's own timer; reviewers see everyone's.
router.get('/time/current', handle((ctx) => workSessions.current(ctx)));
router.post('/time/start', handle((ctx, req) => workSessions.start(ctx, req.body || {})));
router.post('/time/pause', handle((ctx) => workSessions.pause(ctx)));
router.post('/time/resume', handle((ctx) => workSessions.resume(ctx)));
router.post('/time/stop', handle((ctx, req) => workSessions.stop(ctx, req.body || {})));
router.post('/time/manual', handle((ctx, req) => workSessions.addManual(ctx, req.body || {})));
router.get('/time', handle((ctx, req) => workSessions.list(ctx, req.query)));
router.patch('/time/:sessionId', handle((ctx, req) => workSessions.correct(ctx, req.params.sessionId, req.body || {})));
router.post('/time/:sessionId/review', requirePermission('team.review_work'), handle((ctx, req) => workSessions.review(ctx, req.params.sessionId, req.body || {})));

// Team work and compensation review.
const reviewer = requirePermission('team.review_work');
router.get('/team-work', reviewer, handle((ctx, req) => teamWork.report(ctx, req.query)));
router.get('/team-work/credits', reviewer, handle((ctx, req) => teamWork.listCredits(ctx, req.query)));
router.post('/team-work/credits/review', reviewer, handle((ctx, req) => teamWork.reviewCredits(ctx, req.body || {})));
router.get('/team-work/records', reviewer, handle((ctx, req) => teamWork.records(ctx, req.query)));

module.exports = router;
