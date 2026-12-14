'use strict';

const { Op } = require('sequelize');
const {
  WebsiteAudit, Opportunity, Lead, Organization, Finding, ResearchRun, Brand, User,
} = require('../../models');
const { buildPresenceReview } = require('./presenceReview');
const { generateRawToken, hashToken } = require('../../core/security/tokens');
const { runRuleBasedAudit } = require('../../core/crm/websiteAuditor');

function invalid(message, statusCode = 422) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

async function getOpportunityInAgency(opportunityId, agencyOrganizationId) {
  const opportunity = await Opportunity.findOne({
    where: { id: opportunityId, agencyOrganizationId, deletedAt: null },
    include: [{ model: Lead, as: 'sourceLead' }, { model: Organization, as: 'organization' }],
  });
  if (!opportunity) throw invalid('Opportunity not found', 404);
  return opportunity;
}

/**
 * V2: the review comes from what research saw (latest run + findings).
 * Businesses never researched fall back to the older rule-based check.
 */
async function buildReport(opportunity, agencyOrganizationId) {
  const lead = opportunity.sourceLead;
  const business = opportunity.organization;
  if (business) {
    const [run, findings] = await Promise.all([
      ResearchRun.findOne({
        where: { organizationId: business.id, agencyOrganizationId, status: { [Op.in]: ['done', 'partial'] } },
        order: [['finishedAt', 'DESC NULLS LAST'], ['createdAt', 'DESC']],
      }),
      Finding.findAll({ where: { organizationId: business.id, agencyOrganizationId } }),
    ]);
    if (run || findings.length) {
      return buildPresenceReview({
        name: business.name, outcome: run?.outcome || null, checkedAt: run?.finishedAt || null, findings,
      });
    }
  }
  return runRuleBasedAudit({
    hasWebsite: lead ? lead.hasWebsite : Boolean(business?.website),
    website: lead?.website || business?.website,
    rating: lead?.rating,
    reviewCount: lead?.reviewCount,
    category: lead?.category || business?.category,
  });
}

/**
 * Creates the audit if none exists yet, or refreshes an existing one in
 * place — the share token is only generated once and kept stable across
 * refreshes, so a link already handed to a prospect keeps working and
 * simply shows the latest report rather than breaking.
 */
async function generateAudit(opportunityId, agencyOrganizationId, actorUserId) {
  const opportunity = await getOpportunityInAgency(opportunityId, agencyOrganizationId);
  const { score, summary, checks } = await buildReport(opportunity, agencyOrganizationId);

  const existing = await WebsiteAudit.findOne({ where: { opportunityId } });
  const generatedAt = new Date();

  if (existing) {
    await existing.update({
      score, summary, checks, generatedByUserId: actorUserId, generatedAt,
    });
    return { audit: existing, rawToken: null };
  }

  const rawToken = generateRawToken();
  const audit = await WebsiteAudit.create({
    opportunityId,
    agencyOrganizationId,
    score,
    summary,
    checks,
    shareTokenHash: hashToken(rawToken),
    generatedByUserId: actorUserId,
    generatedAt,
  });
  return { audit, rawToken };
}

/**
 * The share token is hashed at rest, so the server can never redisplay
 * a previously-issued raw token — if it's lost, the only way to get a
 * working link again is to mint a new one, invalidating the old one.
 * Mirrors invitationService.resendInvitation's token rotation.
 */
async function rotateShareLink(opportunityId, agencyOrganizationId) {
  const audit = await getForOpportunity(opportunityId, agencyOrganizationId);
  const rawToken = generateRawToken();
  await audit.update({ shareTokenHash: hashToken(rawToken) });
  return { audit, rawToken };
}

async function getForOpportunity(opportunityId, agencyOrganizationId) {
  await getOpportunityInAgency(opportunityId, agencyOrganizationId);
  const audit = await WebsiteAudit.findOne({ where: { opportunityId } });
  if (!audit) throw invalid('No audit has been generated for this opportunity yet', 404);
  return audit;
}

/**
 * Public, unauthenticated lookup by share token — returns only what a
 * prospect should see (business name, website, report), never internal
 * CRM identifiers (opportunityId, agencyOrganizationId, assignee, etc.).
 */
async function getPublicByToken(rawToken) {
  const audit = await WebsiteAudit.findOne({
    where: { shareTokenHash: hashToken(rawToken) },
    include: [{ model: Opportunity, as: 'opportunity', include: [{ model: Lead, as: 'sourceLead' }, { model: Organization, as: 'organization' }] }],
  });
  if (!audit) throw invalid('This report link is invalid', 404);

  const lead = audit.opportunity?.sourceLead;
  const business = audit.opportunity?.organization;
  // Who it's from: the deal's brand (else the agency's default brand) and the person who made it.
  const brandId = audit.opportunity?.brandId;
  const [brand, agency, author] = await Promise.all([
    Brand.findOne({
      where: brandId ? { id: brandId, agencyOrganizationId: audit.agencyOrganizationId } : { agencyOrganizationId: audit.agencyOrganizationId, isDefault: true },
      attributes: ['name'],
    }),
    Organization.findByPk(audit.agencyOrganizationId, { attributes: ['name'] }),
    audit.generatedByUserId ? User.findByPk(audit.generatedByUserId, { attributes: ['name'] }) : null,
  ]);
  return {
    businessName: business?.name || lead?.name || 'This business',
    website: business?.website || lead?.website || null,
    brandName: brand?.name || agency?.name || null,
    preparedBy: author?.name ? String(author.name).trim().split(/\s+/)[0] : null,
    score: audit.score,
    summary: audit.summary,
    checks: audit.checks,
    generatedAt: audit.generatedAt,
  };
}

module.exports = {
  generateAudit, getForOpportunity, getPublicByToken, rotateShareLink,
};
