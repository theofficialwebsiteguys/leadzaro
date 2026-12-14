'use strict';

const { Op } = require('sequelize');
const {
  sequelize, Opportunity, Organization, ContactPoint, Finding,
} = require('../../models');
const { outreachPriority } = require('../../core/crm/scoring');
const findingsService = require('../research/findingsService');
const { recordAudit } = require('../../core/audit/auditService');
const { invalid } = require('./salesCommon');

/**
 * Outreach session (Leadzaro V2 Phase 3, plan §4): one business at a time,
 * best first. A business is ready when nobody has contacted it yet, it isn't
 * closed, do-not-contact, a client or waiting on research, it is mine or
 * unassigned, nobody else has it open, and there is at least one way to
 * reach it (email, Facebook, Instagram or a contact form).
 *
 * Opening a business claims it for CLAIM_MINUTES, so two people working
 * the queue never contact the same business. Claims expire on their own.
 */

const CLAIM_MINUTES = 20;
const CANDIDATE_LIMIT = 200;
const REACHABLE = ['email', 'facebook', 'instagram', 'contact_form'];
const NOT_READY = ['draft', 'needs_research', 'needs_correction', 'unsuitable'];
const UUID = /^[0-9a-f-]{36}$/i;

function candidateWhere(ctx, now) {
  const q = (v) => sequelize.escape(v);
  return {
    agencyOrganizationId: ctx.agencyId,
    deletedAt: null,
    doNotContact: false,
    stage: { [Op.in]: ['new', 'contacting', 'qualified'] },
    [Op.and]: [
      { [Op.or]: [{ qualificationStatus: null }, { qualificationStatus: { [Op.notIn]: NOT_READY } }] },
      { [Op.or]: [{ assignedToUserId: null }, { assignedToUserId: ctx.userId }] },
      { [Op.or]: [{ claimedUntil: null }, { claimedUntil: { [Op.lt]: now } }, { claimedByUserId: ctx.userId }] },
      sequelize.literal(`NOT EXISTS (SELECT 1 FROM "OutreachActivities" a WHERE a."opportunityId" = "Opportunity"."id" AND a."direction" = 'outbound')`),
      sequelize.literal(`EXISTS (SELECT 1 FROM "ContactPoints" p WHERE p."organizationId" = "Opportunity"."organizationId" AND p."status" = 'active' AND p."kind" IN (${REACHABLE.map(q).join(', ')}))`),
    ],
  };
}

/** Ready businesses, best first: [{ opportunity, score, reasons }]. */
async function rankedCandidates(ctx) {
  const now = new Date();
  const rows = await Opportunity.findAll({
    where: candidateWhere(ctx, now),
    attributes: ['id', 'organizationId', 'doNotContact', 'claimedByUserId', 'claimedUntil', 'updatedAt'],
    include: [{
      model: Organization, as: 'organization', attributes: ['id', 'type'], required: true,
      where: { managingAgencyOrganizationId: ctx.agencyId, type: { [Op.ne]: 'client' } },
    }],
    order: [['updatedAt', 'DESC']],
    limit: CANDIDATE_LIMIT,
  });
  if (!rows.length) return [];
  const orgIds = [...new Set(rows.map((r) => r.organizationId))];
  const [allFindings, allPoints] = await Promise.all([
    Finding.findAll({ where: { organizationId: { [Op.in]: orgIds } } }),
    ContactPoint.findAll({ where: { organizationId: { [Op.in]: orgIds }, status: 'active' }, attributes: ['organizationId', 'kind', 'value', 'confidence', 'status'] }),
  ]);
  const group = (list) => list.reduce((map, item) => map.set(item.organizationId, [...(map.get(item.organizationId) || []), item]), new Map());
  const findingsBy = group(allFindings);
  const pointsBy = group(allPoints);
  return rows.map((opportunity) => {
    const { score, reasons } = outreachPriority({
      findings: (findingsBy.get(opportunity.organizationId) || []).map(findingsService.present),
      contactPoints: pointsBy.get(opportunity.organizationId) || [],
    });
    return { opportunity, score, reasons };
  }).sort((a, b) => b.score - a.score);
}

async function status(ctx) {
  const list = await rankedCandidates(ctx);
  const pace = await require('./outreachService').emailPace(ctx);
  return { ready: list.length, capped: list.length >= CANDIDATE_LIMIT, emailsSent: pace.sent, emailLimit: pace.limit };
}

/** Releases every claim I hold except `keepId`. */
async function releaseMine(ctx, keepId = null) {
  const where = { agencyOrganizationId: ctx.agencyId, claimedByUserId: ctx.userId };
  if (keepId) where.id = { [Op.ne]: keepId };
  await Opportunity.update({ claimedByUserId: null, claimedUntil: null }, { where });
}

/**
 * The next business to contact, claimed for me. `skip` holds the ids passed
 * over in this session. The claim is a conditional update, so if someone
 * else claimed it first, the next one is tried.
 */
async function next(ctx, { skip = [] } = {}) {
  const skipped = new Set((Array.isArray(skip) ? skip : []).filter((id) => UUID.test(String(id))).slice(0, 500));
  const list = (await rankedCandidates(ctx)).filter((c) => !skipped.has(c.opportunity.id));
  for (const candidate of list.slice(0, 10)) {
    const now = new Date();
    const [claimed] = await Opportunity.update(
      { claimedByUserId: ctx.userId, claimedUntil: new Date(now.getTime() + CLAIM_MINUTES * 60000) },
      {
        where: {
          id: candidate.opportunity.id,
          agencyOrganizationId: ctx.agencyId,
          [Op.or]: [{ claimedUntil: null }, { claimedUntil: { [Op.lt]: now } }, { claimedByUserId: ctx.userId }],
        },
      },
    );
    if (!claimed) continue;
    await releaseMine(ctx, candidate.opportunity.id);
    return {
      opportunityId: candidate.opportunity.id, score: candidate.score, reasons: candidate.reasons, remaining: list.length - 1,
    };
  }
  await releaseMine(ctx);
  return { opportunityId: null, remaining: 0 };
}

async function loadMine(ctx, opportunityId) {
  if (!UUID.test(String(opportunityId))) throw invalid('Lead not found', 404);
  const opportunity = await Opportunity.findOne({ where: { id: opportunityId, agencyOrganizationId: ctx.agencyId, deletedAt: null } });
  if (!opportunity) throw invalid('Lead not found', 404);
  return opportunity;
}

async function release(ctx, opportunityId) {
  const opportunity = await loadMine(ctx, opportunityId);
  if (opportunity.claimedByUserId === ctx.userId) await opportunity.update({ claimedByUserId: null, claimedUntil: null });
  return { released: true };
}

/** Back to research: the session can't use this business yet. */
async function needsResearch(ctx, opportunityId, { note } = {}) {
  const opportunity = await loadMine(ctx, opportunityId);
  const previous = opportunity.qualificationStatus;
  await opportunity.update({
    qualificationStatus: 'needs_research',
    ...(opportunity.claimedByUserId === ctx.userId ? { claimedByUserId: null, claimedUntil: null } : {}),
  });
  await recordAudit({
    organizationId: ctx.agencyId,
    actorUserId: ctx.userId,
    action: 'qualification.status_changed',
    targetType: 'Opportunity',
    targetId: opportunity.id,
    metadata: { from: previous, to: 'needs_research', via: 'outreach_session', note: note ? String(note).slice(0, 500) : null },
    req: ctx.req,
  });
  return { ok: true };
}

module.exports = {
  CLAIM_MINUTES, status, next, release, needsResearch, rankedCandidates,
};
