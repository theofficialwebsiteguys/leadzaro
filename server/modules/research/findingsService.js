'use strict';

const { Op } = require('sequelize');
const {
  Finding, Opportunity, Organization, ContactPoint, OutreachActivity,
} = require('../../models');
const { outreachPriority, isBackgroundFinding } = require('../../core/crm/scoring');
const ai = require('../../core/integrations/ai/aiAdapter');
const { recordAudit } = require('../../core/audit/auditService');
const { invalid, assertNoSecrets } = require('../sales/salesCommon');

/**
 * Opportunities seen at a business (Leadzaro V2, ADR 0019), stored as
 * Findings. Automatic checks come from what research actually saw; AI may
 * add wording, a suggested service and an angle, never new facts; people
 * confirm, dismiss or add their own.
 *
 * Wording rules: something missing is "couldn't find", with the pages
 * checked; one failed load is not "broken"; nothing is claimed that the
 * evidence doesn't show.
 */

const LABELS = {
  no_website: 'No website',
  social_only: 'Only a social page',
  site_unreachable: 'Website didn’t load',
  not_https: 'Not secure (no https)',
  not_mobile_friendly: 'Not mobile-friendly',
  slow_mobile: 'Slow on phones',
  no_contact_form: 'No contact form or email',
  no_online_booking: 'No online booking found',
  no_online_ordering: 'No online ordering found',
  outdated_site: 'Looks out of date',
  no_app: 'No app',
  other: 'Other',
};
const PRIORITY = {
  no_website: 30, social_only: 28, not_mobile_friendly: 18, site_unreachable: 15, slow_mobile: 12, no_online_booking: 12, no_online_ordering: 12, not_https: 12, no_contact_form: 10, outdated_site: 10, no_app: 10, other: 5,
};
const BOOKING_TYPES = /salon|barber|spa\b|nail|beauty|massage|fitness|gym|yoga|pilates|dentist|dental|chiropract|tattoo|lash|brow|wax|groom|physical therap|med ?spa|clinic|esthetic|aesthetic|hair/i;
const ORDERING_TYPES = /restaurant|pizz|cafe|caf[eé]|coffee|bakery|deli\b|taqueria|taco|sushi|grill|food|bistro|diner|kitchen|burger|bagel|wings|chinese|thai|indian|mexican|italian|catering/i;
const SOCIAL_NAMES = {
  facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok', yelp: 'Yelp', linktree: 'Linktree', youtube: 'YouTube', linkedin: 'LinkedIn', x: 'X',
};

function host(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

function day(value) {
  return new Date(value || Date.now()).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

/**
 * The automatic checks for one research result. Each has a stable checkKey,
 * so a rerun refreshes it, and evidence naming what was looked at.
 */
function checksFromResearch(organization, result, { pageSpeed = null } = {}) {
  const out = [];
  const site = result.website || {};
  const signals = result.signals || {};
  const pagesOk = (site.pages || []).filter((p) => p.ok).map((p) => p.url);
  const checkedOn = day();
  const category = organization.category || '';
  const add = (checkKey, cat, observation, evidence, confidence) => out.push({
    checkKey, category: cat, observation, evidence: { ...evidence, checkedOn }, confidence, priority: PRIORITY[cat] || 0,
  });

  if (!site.url || site.status === 'none') {
    add('no_website', 'no_website', `No website is listed on their Google profile${result.onList ? ', or on the public business list we check' : ''}. That doesn’t prove they have none.`, {
      checks: ['google_listing'].concat(result.onList ? ['business_list'] : []),
    }, result.onList ? 'likely' : 'possible');
    return out;
  }
  if (site.status === 'social_only') {
    const kind = (result.candidates || []).find((c) => c.source === 'google_places' && SOCIAL_NAMES[c.kind])?.kind;
    add('social_only', 'social_only', `Their Google listing points to their ${SOCIAL_NAMES[kind] || 'social'} page instead of a website.`, {
      checks: ['google_listing'], url: site.url,
    }, 'confirmed');
    return out;
  }
  if (site.status === 'failed') {
    add('site_unreachable', 'site_unreachable', `${host(site.url)} didn’t load when we checked on ${checkedOn}${site.error ? ` (${site.error})` : ''}. One failed check isn’t proof it’s down — open it yourself before mentioning it.`, {
      checks: ['homepage_load'], url: site.url, error: site.error || null,
    }, 'possible');
    return out;
  }
  if (site.status !== 'ok') return out; // blocked: we didn't see the site, so we say nothing about it

  const siteHost = host(site.finalUrl || site.url);
  if (site.secure === false) {
    add('not_https', 'not_https', `${siteHost} loads without a secure (https) connection, so browsers show it as “Not secure”.`, {
      checks: ['homepage_load'], url: site.finalUrl || site.url,
    }, 'confirmed');
  }
  if (!signals.viewport && !signals.jsRendered) {
    add('not_mobile_friendly', 'not_mobile_friendly', `The homepage of ${siteHost} has no mobile viewport setting, so on phones it likely shows as a shrunken desktop page.`, {
      checks: ['homepage_html'], url: site.finalUrl || site.url,
    }, 'likely');
  }
  const hasForm = (result.candidates || []).some((c) => c.kind === 'contact_form');
  const hasEmail = (result.candidates || []).some((c) => c.kind === 'email' && c.source === 'website');
  if (!hasForm && !hasEmail && pagesOk.length) {
    add('no_contact_form', 'no_contact_form', `Couldn’t find a contact form or an email address on the ${pagesOk.length} page${pagesOk.length === 1 ? '' : 's'} of ${siteHost} we checked.`, {
      checks: ['site_pages'], pages: pagesOk,
    }, 'likely');
  }
  if (BOOKING_TYPES.test(category) && !(signals.booking || []).length && pagesOk.length) {
    add('no_online_booking', 'no_online_booking', `Couldn’t find online booking on the ${pagesOk.length} page${pagesOk.length === 1 ? '' : 's'} of ${siteHost} we checked.`, {
      checks: ['site_pages'], pages: pagesOk,
    }, 'possible');
  }
  if (ORDERING_TYPES.test(category) && !(signals.ordering || []).length && !(signals.ecommerce || []).length && pagesOk.length) {
    add('no_online_ordering', 'no_online_ordering', `Couldn’t find online ordering on the ${pagesOk.length} page${pagesOk.length === 1 ? '' : 's'} of ${siteHost} we checked.`, {
      checks: ['site_pages'], pages: pagesOk,
    }, 'possible');
  }
  const year = Number(signals.copyrightYear);
  if (year && year <= new Date().getFullYear() - 3) {
    add('outdated_site', 'outdated_site', `The footer of ${siteHost} says © ${year}, which suggests the site hasn’t been updated in a while.`, {
      checks: ['homepage_text'], url: site.finalUrl || site.url, value: year,
    }, 'likely');
  }
  if (pageSpeed?.ok && pageSpeed.score < 50) {
    add('slow_mobile', 'slow_mobile', `Google PageSpeed scored ${siteHost} ${pageSpeed.score}/100 on mobile${pageSpeed.largestPaint ? ` (main content took ${pageSpeed.largestPaint} to appear)` : ''}.`, {
      checks: ['pagespeed_mobile'], url: pageSpeed.checkedUrl, value: pageSpeed.score,
    }, 'confirmed');
  }
  return out;
}

/**
 * Stores the checks for a business: refreshes existing ones, keeps a
 * person's confirm/dismiss, and removes suggested ones that no longer apply.
 */
async function syncChecks(organization, checks, { agencyId, researchRunId = null }) {
  const existing = await Finding.findAll({ where: { organizationId: organization.id, source: 'check' } });
  const byKey = new Map(existing.map((f) => [f.checkKey, f]));
  const keep = new Set();
  for (const c of checks) {
    keep.add(c.checkKey);
    const found = byKey.get(c.checkKey);
    if (found) {
      // eslint-disable-next-line no-await-in-loop
      await found.update({
        observation: c.observation, evidence: c.evidence, confidence: found.status === 'confirmed' ? found.confidence : c.confidence, priority: c.priority, researchRunId,
      });
    } else {
      // eslint-disable-next-line no-await-in-loop
      await Finding.create({
        agencyOrganizationId: agencyId, organizationId: organization.id, source: 'check', status: 'suggested', researchRunId, ...c,
      });
    }
  }
  const stale = existing.filter((f) => !keep.has(f.checkKey) && f.status === 'suggested').map((f) => f.id);
  if (stale.length) await Finding.destroy({ where: { id: stale } });
}

function present(f) {
  return {
    id: f.id,
    category: f.category,
    label: LABELS[f.category] || f.category,
    observation: f.observation,
    evidence: f.evidence,
    confidence: f.confidence,
    source: f.source,
    suggestedService: f.suggestedService,
    benefit: f.benefit,
    angle: f.angle,
    priority: f.priority,
    status: f.status,
    updatedAt: f.updatedAt,
    // On file only: not used in messages, ranking or the free review unless a person confirms it (ADR 0022).
    background: isBackgroundFinding(f),
  };
}

async function listForOrganization(organizationId, { includeDismissed = true } = {}) {
  const where = { organizationId };
  if (!includeDismissed) where.status = { [Op.ne]: 'dismissed' };
  const rows = await Finding.findAll({ where, order: [['priority', 'DESC'], ['createdAt', 'ASC']] });
  return rows.map(present);
}

async function loadBusiness(ctx, opportunityId) {
  const opportunity = await Opportunity.findOne({ where: { id: opportunityId, agencyOrganizationId: ctx.agencyId, deletedAt: null } });
  if (!opportunity) throw invalid('Lead not found', 404);
  const organization = await Organization.findOne({ where: { id: opportunity.organizationId, managingAgencyOrganizationId: ctx.agencyId } });
  if (!organization) throw invalid('Lead not found', 404);
  return { opportunity, organization };
}

/** Priority with its reasons, from what's on file now. */
async function priorityFor(organization, opportunity) {
  const [list, points, contacted] = await Promise.all([
    listForOrganization(organization.id),
    ContactPoint.findAll({ where: { organizationId: organization.id, status: 'active' }, attributes: ['kind', 'value', 'confidence', 'status'] }),
    OutreachActivity.count({ where: { organizationId: organization.id, direction: 'outbound' } }),
  ]);
  return outreachPriority({
    findings: list, contactPoints: points, doNotContact: Boolean(opportunity.doNotContact), isClient: organization.type === 'client', contactedBefore: contacted > 0,
  });
}

async function listForLead(ctx, opportunityId) {
  const { organization, opportunity } = await loadBusiness(ctx, opportunityId);
  return {
    findings: await listForOrganization(organization.id),
    priority: await priorityFor(organization, opportunity),
    brandId: opportunity.brandId || null,
    aiEnabled: ai.configured(),
  };
}

/** confirm | dismiss | restore on one finding. */
async function reviewFinding(ctx, opportunityId, findingId, action) {
  if (!['confirm', 'dismiss', 'restore'].includes(action)) throw invalid('Unknown action');
  if (!/^[0-9a-f-]{36}$/i.test(String(findingId))) throw invalid('Not found', 404);
  const { organization } = await loadBusiness(ctx, opportunityId);
  const finding = await Finding.findOne({ where: { id: findingId, organizationId: organization.id } });
  if (!finding) throw invalid('Not found', 404);
  const status = { confirm: 'confirmed', dismiss: 'dismissed', restore: 'suggested' }[action];
  await finding.update({
    status, statusChangedByUserId: ctx.userId, statusChangedAt: new Date(), ...(action === 'confirm' ? { confidence: 'confirmed' } : {}),
  });
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: `research.finding_${action}`, targetType: 'Organization', targetId: organization.id, metadata: { findingId }, req: ctx.req,
  });
  return listForLead(ctx, opportunityId);
}

/** An observation a person made ("Their menu is a blurry photo"), confirmed by them. */
async function addByHand(ctx, opportunityId, input) {
  const observation = String(input.observation || '').trim();
  if (!observation) throw invalid('Describe what you noticed.', 422, { field: 'observation' });
  if (observation.length > 1000) throw invalid('Keep it under 1,000 characters.', 422, { field: 'observation' });
  assertNoSecrets(observation, 'Observation');
  const category = Finding.CATEGORIES.includes(input.category) ? input.category : 'other';
  const { organization } = await loadBusiness(ctx, opportunityId);
  await Finding.create({
    agencyOrganizationId: ctx.agencyId,
    organizationId: organization.id,
    category,
    observation,
    evidence: { by: ctx.userId, at: new Date().toISOString(), note: String(input.evidence || '').trim().slice(0, 500) || null },
    confidence: 'confirmed',
    source: 'employee',
    status: 'confirmed',
    priority: PRIORITY[category] || 5,
    createdByUserId: ctx.userId,
    statusChangedByUserId: ctx.userId,
    statusChangedAt: new Date(),
  });
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'research.finding_added', targetType: 'Organization', targetId: organization.id, metadata: { category }, req: ctx.req,
  });
  return listForLead(ctx, opportunityId);
}

module.exports = {
  LABELS, PRIORITY, BOOKING_TYPES, ORDERING_TYPES, checksFromResearch, syncChecks, listForOrganization, listForLead, priorityFor, reviewFinding, addByHand, present,
};
