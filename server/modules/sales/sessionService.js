'use strict';

const { Op, QueryTypes } = require('sequelize');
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

/*
 * One path to Reach out (ADR 0021): a business added from Find is researched
 * on its own, then is either ready (a way to reach it) or needs a contact.
 * These SQL pieces keep Find, the Businesses list and the queue in step.
 * `opp` and `org` are the table aliases of the surrounding query.
 */
const OPEN_STAGES = ['new', 'contacting', 'qualified'];
const STALE_RESEARCH_MINUTES = 3;
const sqlList = (values) => values.map((v) => sequelize.escape(v)).join(', ');
const outreachSql = (opp, org) => {
  const sent = `EXISTS (SELECT 1 FROM "OutreachActivities" a WHERE a."opportunityId" = "${opp}"."id" AND a."direction" = 'outbound')`;
  const reachable = `EXISTS (SELECT 1 FROM "ContactPoints" p WHERE p."organizationId" = "${opp}"."organizationId" AND p."status" = 'active' AND p."kind" IN (${sqlList(REACHABLE)}))`;
  const researching = `("${org}"."emailDiscovery"->>'status' = 'checking' AND COALESCE(("${org}"."emailDiscovery"->>'startedAt')::timestamptz, now()) > now() - interval '${STALE_RESEARCH_MINUTES} minutes')`;
  const open = `NOT ${sent} AND "${opp}"."stage" IN (${sqlList(OPEN_STAGES)})`;
  const inSales = `("${opp}"."qualificationStatus" IS NULL OR "${opp}"."qualificationStatus" = 'assigned')`;
  return {
    contacted: sent,
    researching: `(${open} AND ${researching})`,
    ready: `(${open} AND ${inSales} AND ${reachable} AND NOT ${researching})`,
    needs_contact: `(${open} AND ("${opp}"."qualificationStatus" = 'needs_research' OR (${inSales} AND NOT ${reachable} AND NOT ${researching})))`,
  };
};

const STATE_LABELS = {
  researching: 'Researching…',
  ready: 'Ready to reach out',
  needs_contact: 'Needs a contact',
  sent_back: 'Sent back for research',
  qualifying: 'Being qualified',
  contacted: 'Contacted',
  in_progress: 'In progress',
  closed: 'Closed',
};

/** Where each business stands on the way to Reach out: { [opportunityId]: { state, label, ways } }. */
async function outreachStates(ctx, opportunityIds) {
  const ids = [...new Set((opportunityIds || []).map(String))].filter((id) => UUID.test(id)).slice(0, 200);
  if (!ids.length) return {};
  const opportunities = await Opportunity.findAll({
    where: { id: { [Op.in]: ids }, agencyOrganizationId: ctx.agencyId, deletedAt: null },
    attributes: ['id', 'organizationId', 'stage', 'doNotContact', 'qualificationStatus', 'archivedAt'],
    include: [{ model: Organization, as: 'organization', attributes: ['id', 'type', 'email', 'emailDiscovery', 'detailsSource'] }],
  });
  if (!opportunities.length) return {};
  const [points, sentRows] = await Promise.all([
    ContactPoint.findAll({
      where: { organizationId: { [Op.in]: [...new Set(opportunities.map((o) => o.organizationId))] }, status: 'active', kind: { [Op.in]: REACHABLE } },
      attributes: ['organizationId', 'kind'],
    }),
    sequelize.query(`SELECT DISTINCT "opportunityId" FROM "OutreachActivities" WHERE "direction" = 'outbound' AND "opportunityId" IN (${sqlList(opportunities.map((o) => o.id))})`, { type: QueryTypes.SELECT }),
  ]);
  const sent = new Set(sentRows.map((r) => r.opportunityId));
  // eslint-disable-next-line global-require
  const { present } = require('./contactDiscoveryService');
  return Object.fromEntries(opportunities.map((o) => {
    const ways = [...new Set(points.filter((p) => p.organizationId === o.organizationId).map((p) => p.kind))];
    let state;
    if (o.doNotContact || o.archivedAt || ['won', 'lost'].includes(o.stage) || o.qualificationStatus === 'unsuitable' || o.organization?.type === 'client') state = 'closed';
    else if (sent.has(o.id)) state = 'contacted';
    else if (!OPEN_STAGES.includes(o.stage)) state = 'in_progress';
    else if (o.qualificationStatus === 'needs_research') state = 'sent_back';
    else if (NOT_READY.includes(o.qualificationStatus)) state = 'qualifying';
    else if (o.organization && present(o.organization).status === 'checking') state = 'researching';
    else state = ways.length ? 'ready' : 'needs_contact';
    return [o.id, { state, label: STATE_LABELS[state], ways }];
  }));
}

/** Businesses of mine that research couldn't find a way to reach. */
async function needsContactCount(ctx) {
  const [row] = await sequelize.query(`SELECT COUNT(*)::int AS n FROM "Opportunities" o JOIN "Organizations" g ON g."id" = o."organizationId"
    WHERE o."agencyOrganizationId" = :agency AND o."deletedAt" IS NULL AND o."archivedAt" IS NULL AND o."doNotContact" = false AND o."isTest" = false
      AND o."assignedToUserId" = :user AND g."type" <> 'client' AND ${outreachSql('o', 'g').needs_contact}`, {
    replacements: { agency: ctx.agencyId, user: ctx.userId }, type: QueryTypes.SELECT,
  });
  return row?.n || 0;
}

async function status(ctx) {
  const list = await rankedCandidates(ctx);
  const pace = await require('./outreachService').emailPace(ctx);
  return {
    ready: list.length, capped: list.length >= CANDIDATE_LIMIT, emailsSent: pace.sent, emailLimit: pace.limit, needsContact: await needsContactCount(ctx),
  };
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

/**
 * Research is done for a business the session sent back (a way to reach it
 * was found or added): it goes back to the Reach out queue, as it was before.
 */
async function backToOutreach(ctx, opportunityId) {
  if (!UUID.test(String(opportunityId))) throw invalid('Lead not found', 404);
  const opportunity = await Opportunity.findOne({ where: { id: opportunityId, agencyOrganizationId: ctx.agencyId, deletedAt: null } });
  if (!opportunity) throw invalid('Lead not found', 404);
  if (opportunity.assignedToUserId && opportunity.assignedToUserId !== ctx.userId && !ctx.can('leads.assign')) {
    throw invalid('This business belongs to a teammate.', 403);
  }
  if (opportunity.qualificationStatus !== 'needs_research') throw invalid('This business isn’t waiting on research.', 409);
  const state = (await outreachStates(ctx, [opportunity.id]))[opportunity.id];
  if (!state?.ways.length) throw invalid('Add a way to reach them first — an email, a Facebook or Instagram page, or a contact form.', 409);
  // Back to where it was: handed to sales by a qualifier, or added straight to sales.
  const to = opportunity.qualifiedByUserId ? 'assigned' : null;
  await opportunity.update({
    qualificationStatus: to,
    assignedToUserId: opportunity.assignedToUserId || ctx.userId,
    ...(to === 'assigned' && !opportunity.salesAcceptedAt ? { salesAcceptedAt: new Date() } : {}),
  });
  await recordAudit({
    organizationId: ctx.agencyId,
    actorUserId: ctx.userId,
    action: 'qualification.status_changed',
    targetType: 'Opportunity',
    targetId: opportunity.id,
    metadata: { from: 'needs_research', to, via: 'back_to_outreach' },
    req: ctx.req,
  });
  return { ok: true, outreach: (await outreachStates(ctx, [opportunity.id]))[opportunity.id] };
}

module.exports = {
  CLAIM_MINUTES, status, next, release, needsResearch, backToOutreach, rankedCandidates, outreachStates, outreachSql,
};
