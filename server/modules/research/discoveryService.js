'use strict';

const { sequelize, DiscoveredPlace, SavedSearch } = require('../../models');
const { invalid } = require('../sales/salesCommon');

/**
 * What the team has already seen in searches, and saved searches
 * (Leadzaro V2, ADR 0019). Only Google's place id and our own status are
 * stored, which Google's terms allow keeping.
 *
 * Results seen in an earlier search are marked, so "continue this search"
 * can hide them and nobody pays to look at the same businesses twice.
 */

const SEEN_REAL_ID = /^[A-Za-z0-9_-]{10,255}$/; // demo results have made-up ids
// Seen within the last few hours is the same sitting (a refined or deeper search), not "seen before".
const SAME_SITTING_MS = 4 * 3600 * 1000;

/** Records these results as seen; returns placeId → { status, firstSeenAt } for those seen before now. */
async function markSeen(agencyId, items, { savedSearchId = null } = {}) {
  const ids = [...new Set(items.map((i) => i.googlePlaceId || i.id).filter((id) => id && SEEN_REAL_ID.test(id) && !String(id).startsWith('demo')))];
  if (!ids.length) return new Map();
  const existing = await DiscoveredPlace.findAll({ where: { agencyOrganizationId: agencyId, googlePlaceId: ids } });
  const earlier = Date.now() - SAME_SITTING_MS;
  const before = new Map(existing
    .filter((p) => p.status !== 'seen' || new Date(p.firstSeenAt).getTime() < earlier)
    .map((p) => [p.googlePlaceId, { status: p.status, firstSeenAt: p.firstSeenAt }]));
  const now = new Date();
  const known = new Set(existing.map((p) => p.googlePlaceId));
  const fresh = ids.filter((id) => !known.has(id)).map((googlePlaceId) => ({
    agencyOrganizationId: agencyId, googlePlaceId, status: 'seen', savedSearchId, firstSeenAt: now, lastSeenAt: now,
  }));
  if (fresh.length) await DiscoveredPlace.bulkCreate(fresh, { ignoreDuplicates: true });
  if (existing.length) {
    await DiscoveredPlace.update({ lastSeenAt: now }, { where: { agencyOrganizationId: agencyId, googlePlaceId: existing.map((p) => p.googlePlaceId) } });
  }
  return before;
}

/**
 * Adds `seen` to each result. With hideSeen, results seen in an earlier
 * search (or dismissed) are left out unless they are already in Leadzaro.
 */
async function annotateSeen(agencyId, items, { hideSeen = false, savedSearchId = null } = {}) {
  const before = await markSeen(agencyId, items, { savedSearchId });
  let hidden = 0;
  const out = [];
  for (const item of items) {
    const seen = before.get(item.googlePlaceId || item.id) || null;
    if (hideSeen && seen && !item.pipeline) {
      hidden += 1;
      continue; // eslint-disable-line no-continue
    }
    out.push({ ...item, seen });
  }
  return { items: out, hiddenSeen: hidden };
}

/** "Not a fit" on a search result: hidden from later searches that hide seen results. */
async function dismissPlace(ctx, placeId, { undo = false } = {}) {
  const id = String(placeId || '');
  if (!SEEN_REAL_ID.test(id)) throw invalid('Missing listing id');
  const [place] = await DiscoveredPlace.findOrCreate({
    where: { agencyOrganizationId: ctx.agencyId, googlePlaceId: id },
    defaults: { status: 'seen' },
  });
  if (place.status === 'saved') return { status: place.status };
  await place.update({ status: undo ? 'seen' : 'dismissed', statusChangedByUserId: ctx.userId });
  return { status: place.status };
}

/** Marks a result as saved into Leadzaro (called when a lead is created from a search). */
async function markSaved(agencyId, placeId, organizationId) {
  if (!placeId || !SEEN_REAL_ID.test(String(placeId))) return;
  await sequelize.query(`
    INSERT INTO "DiscoveredPlaces" (id, "agencyOrganizationId", "googlePlaceId", status, "organizationId", "firstSeenAt", "lastSeenAt", "createdAt", "updatedAt")
    VALUES (gen_random_uuid(), :agencyId, :placeId, 'saved', :organizationId, now(), now(), now(), now())
    ON CONFLICT ("agencyOrganizationId", "googlePlaceId") DO UPDATE SET status = 'saved', "organizationId" = EXCLUDED."organizationId", "updatedAt" = now()
  `, { replacements: { agencyId, placeId: String(placeId), organizationId } });
}

// ------------------------------------------------------------ saved searches

/** The search form's choices, stored as plain JSON for the screen to restore. */
function cleanParams(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw invalid('Nothing to save.');
  const json = JSON.stringify(params);
  if (json.length > 8000) throw invalid('That search is too large to save.');
  return JSON.parse(json);
}

async function listSearches(ctx) {
  const rows = await SavedSearch.findAll({ where: { agencyOrganizationId: ctx.agencyId, deletedAt: null }, order: [['updatedAt', 'DESC']], limit: 50 });
  return {
    searches: rows.map((r) => ({
      id: r.id, name: r.name, params: r.params, lastRunAt: r.lastRunAt, runCount: r.runCount, mine: r.createdByUserId === ctx.userId,
    })),
  };
}

async function saveSearch(ctx, { name, params }) {
  const label = String(name || '').trim().slice(0, 120);
  if (!label) throw invalid('Give the search a name.', 422, { field: 'name' });
  const row = await SavedSearch.create({
    agencyOrganizationId: ctx.agencyId, createdByUserId: ctx.userId, name: label, params: cleanParams(params),
  });
  return { id: row.id, ...(await listSearches(ctx)) };
}

async function deleteSearch(ctx, id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) throw invalid('Not found', 404);
  const row = await SavedSearch.findOne({ where: { id, agencyOrganizationId: ctx.agencyId, deletedAt: null } });
  if (!row) throw invalid('Not found', 404);
  // The person who saved it, or someone who manages the workspace.
  if (row.createdByUserId !== ctx.userId && !ctx.can('workspace.manage')) throw invalid('Only the person who saved this search can remove it.', 403);
  await row.update({ deletedAt: new Date() });
  return listSearches(ctx);
}

/** Records a run of a saved search (when the search came from one). */
async function noteRun(agencyId, savedSearchId) {
  if (!savedSearchId || !/^[0-9a-f-]{36}$/i.test(String(savedSearchId))) return null;
  const [count] = await SavedSearch.update(
    { lastRunAt: new Date(), runCount: sequelize.literal('"runCount" + 1') },
    { where: { id: savedSearchId, agencyOrganizationId: agencyId, deletedAt: null } },
  );
  return count ? savedSearchId : null;
}

module.exports = {
  markSeen, annotateSeen, dismissPlace, markSaved, listSearches, saveSearch, deleteSearch, noteRun,
};
