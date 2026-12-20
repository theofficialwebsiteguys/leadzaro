'use strict';

const { Op, QueryTypes } = require('sequelize');
const {
  sequelize, Organization, ResearchRun, ContactPoint, Opportunity, Lead,
} = require('../../models');
const { defineJob, scheduleJob, enqueue } = require('../../core/jobs/queue');
const { researchBusiness } = require('./researchEngine');
const contactPoints = require('./contactPointService');
const openPlaces = require('./openPlacesService');
const findings = require('./findingsService');
const pagespeed = require('../../core/integrations/pagespeed/pagespeedAdapter');
const usage = require('../../core/usage/usageService');
const ai = require('../../core/integrations/ai/aiAdapter');
const analysis = require('./analysisService');

/**
 * Automated research for one business (Leadzaro V2, ADR 0019).
 *
 * A durable job ("research.business", one at a time per business) runs the
 * engine: the Google listing, their website, then the public business list
 * (ADR 0023) for what's missing. Findings are stored as ContactPoints with their evidence and confidence, and the older
 * emailDiscovery record is kept up to date so existing screens keep working.
 */

const JOB = 'research.business';
const CATCH_UP_JOB = 'research.catch_up';
const CATCH_UP_LIMIT = 60; // a night, one after the other
const STALE_RUN_MS = 10 * 60 * 1000;
const RANK = { confirmed: 3, likely: 2, possible: 1 };

// Engine runs at once in this process (search results and inline jobs), like the old queue of three.
const MAX_CONCURRENT = 3;
let running = 0;
const waiting = [];
function limited(work) {
  return new Promise((resolve, reject) => {
    const start = () => {
      running += 1;
      Promise.resolve().then(work).then(resolve, reject).finally(() => {
        running -= 1;
        const next = waiting.shift();
        if (next) next();
      });
    };
    if (running < MAX_CONCURRENT) start();
    else waiting.push(start);
  });
}

function factsFor(organization) {
  return {
    name: organization.name,
    city: organization.city,
    state: organization.state,
    website: organization.website,
    phone: organization.phone,
    category: organization.category,
    email: organization.email,
    facebookUrl: organization.facebookUrl,
  };
}

/**
 * Where a business is, for the public business list: the position Google gave
 * with the lead, or, for one added by hand, roughly its town (any other lead there).
 */
async function positionFor(organization) {
  const attributes = ['latitude', 'longitude'];
  const placed = { latitude: { [Op.ne]: null }, longitude: { [Op.ne]: null } };
  const opportunity = await Opportunity.findOne({ where: { organizationId: organization.id, sourceLeadId: { [Op.ne]: null } }, attributes: ['sourceLeadId'], order: [['createdAt', 'DESC']] });
  const own = opportunity ? await Lead.findOne({ where: { id: opportunity.sourceLeadId, ...placed }, attributes }) : null;
  if (own) return { lat: Number(own.latitude), lng: Number(own.longitude) };
  if (!organization.city || !organization.state) return null;
  const nearby = await Lead.findOne({ where: { city: organization.city, state: organization.state, ...placed }, attributes });
  return nearby ? { lat: Number(nearby.latitude), lng: Number(nearby.longitude), approximate: true } : null;
}

/**
 * The engine's result in the shape of the older discovery record
 * (contactDiscoveryService.present/applyResult). An email found on their
 * own site fills the email field as before; one from the public business
 * list waits for a person to confirm it.
 */
function toLegacy(result, { facebookUrl = null } = {}) {
  const now = new Date().toISOString();
  const emails = result.candidates.filter((c) => c.kind === 'email' && c.verification !== 'no_mx')
    .sort((a, b) => (RANK[b.confidence] - RANK[a.confidence]) || ((b.details?.preferred ? 1 : 0) - (a.details?.preferred ? 1 : 0)));
  const usable = emails.filter((c) => c.source === 'website' && RANK[c.confidence] >= RANK.likely);
  const best = usable[0] || null;
  const facebooks = result.candidates.filter((c) => c.kind === 'facebook').sort((a, b) => RANK[b.confidence] - RANK[a.confidence]);
  const fb = facebooks[0] || null;
  let facebook = null;
  if (facebookUrl) facebook = { url: facebookUrl, match: 'on_record' };
  else if (fb) {
    let match = 'uncertain';
    if (fb.source === 'google_places') match = 'google_listing';
    else if (fb.source === 'website' && RANK[fb.confidence] >= RANK.likely) match = 'linked_from_website';
    facebook = {
      url: fb.url, match, sourceUrl: fb.sourceUrl, confidence: fb.confidence, others: facebooks.slice(1, 4).map((f) => f.url),
    };
  }
  const site = result.website || {};
  let status;
  if (best) status = 'found';
  else if (emails.length) status = 'needs_review';
  else if (['failed', 'blocked'].includes(site.status) && !result.outcome.contactable) status = 'failed';
  else if (!site.url || site.status === 'social_only') status = 'needs_review';
  else status = 'none_found';

  return {
    status,
    checkedAt: now,
    email: best?.value || null,
    emailSourceUrl: best?.sourceUrl || null,
    emailSource: best ? best.source : null,
    candidates: emails.slice(0, 5).map((c) => ({
      email: c.value, sourceUrl: c.sourceUrl, via: c.details?.via || c.source, sameDomain: Boolean(c.details?.sameDomain), freeProvider: Boolean(c.details?.freeProvider), preferred: Boolean(c.details?.preferred), confidence: c.confidence, source: c.source,
    })),
    rejected: [],
    pages: (site.pages || []).map((p) => ({
      url: p.url, ok: p.ok, status: p.status || null, error: p.ok ? null : (p.error || null),
    })),
    website: site.url ? {
      url: site.url, finalUrl: site.finalUrl || null, reachable: site.status === 'ok', secure: site.secure ?? null, error: site.error || null, errorKind: site.errorKind || null, checkedAt: now, standalone: site.status !== 'social_only', foundVia: site.foundVia || null,
    } : null,
    facebook,
    summary: result.outcome.summary,
    engine: 'v2',
    outcome: result.outcome,
    steps: result.steps,
  };
}

/** Runs the engine for a business that isn't saved yet (search results). */
async function researchFacts(facts) {
  // Someone is waiting on screen, so an area that is still loading isn't waited for long.
  const result = await limited(() => researchBusiness(facts, { lookup: (f) => openPlaces.lookup(f, { waitMs: 8000 }) }));
  return { result, legacy: toLegacy(result, { facebookUrl: null }) };
}

/** After a research run: Instagram and other confirmed profiles go into socialLinks for older screens. */
async function mirrorProfiles(organization) {
  const points = await ContactPoint.findAll({ where: { organizationId: organization.id, status: 'active', isPrimary: true, confidence: 'confirmed' } });
  const links = Array.isArray(organization.socialLinks) ? [...organization.socialLinks] : [];
  let changed = false;
  for (const p of points) {
    if (!['instagram', 'tiktok', 'youtube', 'yelp'].includes(p.kind)) continue; // eslint-disable-line no-continue
    if (links.some((l) => l.platform === p.kind)) continue; // eslint-disable-line no-continue
    links.push({ platform: p.kind, url: p.url || p.value });
    changed = true;
  }
  if (changed) await organization.update({ socialLinks: links });
}

/** Stores a finished result: ContactPoints, opportunity checks, the older discovery record and the run. */
async function storeResult(organization, result, {
  agencyId, run = null, userId = null, trigger = 'auto', pageSpeed = null,
}) {
  await contactPoints.saveCandidates(organization, result.candidates, { agencyId, researchRunId: run?.id || null });
  await findings.syncChecks(organization, findings.checksFromResearch(organization, result, { pageSpeed }), { agencyId, researchRunId: run?.id || null });
  // eslint-disable-next-line global-require
  const { applyResult } = require('../sales/contactDiscoveryService');
  const updated = await applyResult(organization, toLegacy(result, { facebookUrl: organization.facebookUrl }), { userId, trigger });
  await mirrorProfiles(updated);
  if (run) {
    await run.update({
      status: result.outcome.contactable || result.candidates.length ? 'done' : 'partial',
      steps: result.steps,
      outcome: {
        ...result.outcome,
        website: result.website ? {
          url: result.website.url, finalUrl: result.website.finalUrl || null, status: result.website.status, foundVia: result.website.foundVia, pagesChecked: result.website.pagesChecked, secure: result.website.secure ?? null,
        } : null,
        // What their homepage says and shows: read by AI analysis and drafts (untrusted text).
        site: result.website?.status === 'ok' ? {
          title: result.title || null, excerpt: result.excerpt || null, signals: result.signals || null, pageSpeed: pageSpeed?.ok ? pageSpeed : null,
        } : null,
      },
      summary: result.outcome.summary,
      finishedAt: new Date(),
    });
  }
  return updated;
}

/** The job: research one business and store what was found. */
async function runJob({
  runId, organizationId, agencyId, userId = null, trigger = 'auto',
}) {
  const organization = await Organization.findOne({ where: { id: organizationId, managingAgencyOrganizationId: agencyId } });
  const run = runId ? await ResearchRun.findByPk(runId) : null;
  if (!organization) {
    if (run) await run.update({ status: 'skipped', summary: 'The business was removed.', finishedAt: new Date() });
    return { skipped: true };
  }
  if (run) await run.update({ status: 'running', startedAt: new Date() });
  try {
    const facts = { ...factsFor(organization), position: await positionFor(organization) };
    const result = await limited(() => researchBusiness(facts, { lookup: openPlaces.lookup }));
    // Optional mobile speed check (free with a key), only for a site we could read.
    let pageSpeed = null;
    if (pagespeed.configured() && result.website?.status === 'ok') {
      const allowed = await usage.reserve({
        agencyOrganizationId: agencyId, provider: 'pagespeed', operation: 'mobile_score', costMicros: 0, organizationId, researchRunId: run?.id || null,
      }).catch(() => ({ ok: false }));
      if (allowed.ok) {
        pageSpeed = await pagespeed.mobileScore(result.website.finalUrl || result.website.url);
        result.steps.push({
          key: 'pagespeed', status: pageSpeed.ok ? 'done' : 'failed', summary: pageSpeed.ok ? `Google PageSpeed (mobile): ${pageSpeed.score}/100.` : `PageSpeed check didn’t run (${pageSpeed.error}).`, at: new Date().toISOString(),
        });
      }
    }
    await storeResult(organization, result, {
      agencyId, run, userId, trigger, pageSpeed,
    });
    // AI wording for the opportunities (when AI is on and within budget). Never fails the job.
    // The nightly catch-up spends nothing on businesses it still can't reach.
    if (ai.configured() && (trigger !== 'catch_up' || result.outcome.contactable)) {
      const analysed = await analysis.analyze(organization, { agencyId, userId }).catch((err) => ({ ok: false, reason: 'error', message: err.message }));
      const step = {
        key: 'analysis',
        status: analysed.ok ? 'done' : 'skipped',
        summary: analysed.ok ? `AI explained ${analysed.analysed} opportunit${analysed.analysed === 1 ? 'y' : 'ies'}${analysed.notes ? ` and noted ${analysed.notes} more` : ''}.` : `AI explanation skipped (${analysed.reason === 'budget' ? 'budget reached' : analysed.reason}).`,
        at: new Date().toISOString(),
      };
      if (run) await run.update({ steps: [...(run.steps || []), step], costMicros: (run.costMicros || 0) + (analysed.costMicros || 0) });
    }
    return { status: run?.status || 'done' };
  } catch (err) {
    if (run) await run.update({ status: 'failed', error: String(err.message || err).slice(0, 1000), finishedAt: new Date() });
    // The business keeps a readable state; the job's own retry may still succeed.
    await organization.update({
      emailDiscovery: {
        ...(organization.emailDiscovery || {}), status: 'failed', checkedAt: new Date().toISOString(), summary: 'The check stopped unexpectedly. Retry it.',
      },
    });
    throw err;
  }
}

defineJob(JOB, runJob, { concurrency: 2, retryLimit: 1, expireInSeconds: 300 });

/**
 * Nightly: looks again for a way to reach open businesses that have none.
 * Covers the ones researched before the public business list existed, and
 * tries everyone else again once a month, as the list is updated.
 */
async function catchUp({ limit = CATCH_UP_LIMIT } = {}) {
  // eslint-disable-next-line global-require
  const { outreachSql } = require('../sales/sessionService');
  const stuck = await sequelize.query(`
    SELECT g."id" AS "organizationId", o."agencyOrganizationId" AS "agencyId", MAX(o."updatedAt") AS "updatedAt"
    FROM "Opportunities" o JOIN "Organizations" g ON g."id" = o."organizationId" AND g."managingAgencyOrganizationId" = o."agencyOrganizationId"
    WHERE o."deletedAt" IS NULL AND o."archivedAt" IS NULL AND o."doNotContact" = false AND o."isTest" = false AND g."type" <> 'client'
      AND ${outreachSql('o', 'g').needs_contact}
      AND NOT EXISTS (SELECT 1 FROM "ResearchRuns" r WHERE r."organizationId" = g."id"
        AND (r."createdAt" > now() - interval '1 day' OR (r."createdAt" > now() - interval '30 days' AND r."steps" @> '[{"key":"list","status":"done"}]')))
    GROUP BY g."id", o."agencyOrganizationId" ORDER BY "updatedAt" DESC LIMIT :limit`, { replacements: { limit }, type: QueryTypes.SELECT });
  let found = 0;
  for (const { organizationId, agencyId } of stuck) {
    // eslint-disable-next-line no-await-in-loop
    const run = await ResearchRun.create({
      agencyOrganizationId: agencyId, organizationId, trigger: 'catch_up', status: 'queued',
    });
    // eslint-disable-next-line no-await-in-loop
    await runJob({
      runId: run.id, organizationId, agencyId, trigger: 'catch_up',
    }).catch(() => {}); // recorded on the run; the next one still goes ahead
    // eslint-disable-next-line no-await-in-loop
    if ((await run.reload()).outcome?.contactable) found += 1;
  }
  return { checked: stuck.length, found };
}

defineJob(CATCH_UP_JOB, () => catchUp(), { concurrency: 1, retryLimit: 0, expireInSeconds: 3000 });
scheduleJob(CATCH_UP_JOB, '15 9 * * *');

/**
 * Marks the business as being checked and queues a research run. A run
 * already waiting or running for this business is reused, not doubled.
 */
async function startResearch(organization, { agencyId, userId = null, trigger = 'auto' }) {
  const active = await ResearchRun.findOne({
    where: { organizationId: organization.id, status: { [Op.in]: ['queued', 'running'] }, createdAt: { [Op.gte]: new Date(Date.now() - STALE_RUN_MS) } },
    order: [['createdAt', 'DESC']],
  });
  if (active) return active;
  const run = await ResearchRun.create({
    agencyOrganizationId: agencyId, organizationId: organization.id, trigger, status: 'queued', startedByUserId: userId,
  });
  await organization.update({
    emailDiscovery: {
      ...(organization.emailDiscovery || {}), status: 'checking', startedAt: new Date().toISOString(), summary: 'Researching: their listing, website and public profiles…', runId: run.id,
    },
  });
  await enqueue(JOB, {
    runId: run.id, organizationId: organization.id, agencyId, userId, trigger,
  }, { key: organization.id });
  return run;
}

/** Latest run for a business, for progress and the "what was checked" list. */
async function latestRun(organizationId) {
  const run = await ResearchRun.findOne({ where: { organizationId }, order: [['createdAt', 'DESC']] });
  if (!run) return null;
  return {
    id: run.id, status: run.status, trigger: run.trigger, steps: run.steps, outcome: run.outcome, summary: run.summary, cost: run.costMicros / 1000000, createdAt: run.createdAt, finishedAt: run.finishedAt,
  };
}

module.exports = {
  JOB, startResearch, runJob, catchUp, researchFacts, storeResult, toLegacy, latestRun, factsFor,
};
