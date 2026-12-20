'use strict';

const {
  sequelize, ContactPoint, Opportunity, Organization,
} = require('../../models');
const { recordAudit } = require('../../core/audit/auditService');
const {
  invalid, isEmail, toE164,
} = require('../sales/salesCommon');
const emailSources = require('../sales/emailSources');
const { classifySocialUrl } = require('./socialProfiles');
const { parsePastedText } = require('./pasteParser');

/**
 * Ways to reach a business (Leadzaro V2, ADR 0019): every email, phone,
 * social profile and contact form, with where it was found and how sure we
 * are. Research adds candidates; people confirm, reject, choose the main
 * one, add their own or paste text to be read.
 *
 * Older code reads Organization.email, facebookUrl and socialLinks, so the
 * chosen ones are mirrored there. Anything a person entered by hand always
 * wins over research.
 */

const RANK = { confirmed: 3, likely: 2, possible: 1 };
const SOCIAL_LINK_KINDS = ['instagram', 'tiktok', 'youtube', 'linkedin', 'x', 'yelp'];
const ORDER = ['email', 'facebook', 'instagram', 'contact_form', 'phone', 'tiktok', 'yelp', 'linktree', 'youtube', 'linkedin', 'x', 'other'];
const SOURCE_LABELS = {
  website: 'Their website', google_places: 'Google listing', open_data: 'Public business list', search: 'Web search', manual: 'Added by hand', paste: 'Pasted by hand', legacy: 'On file', import: 'Imported',
};

// Good guesses from outside sources: never the main entry until a person says it's theirs.
const NEEDS_A_PERSON = ['search', 'open_data'];

// ------------------------------------------------------------ research results

/**
 * Stores what a research run found. Existing entries are refreshed and only
 * ever become more certain; one a person rejected is never brought back.
 */
async function saveCandidates(organization, candidates, { agencyId, researchRunId = null }) {
  const now = new Date();
  const existing = await ContactPoint.findAll({ where: { organizationId: organization.id } });
  const byKey = new Map(existing.map((p) => [`${p.kind}:${p.value}`, p]));
  for (const c of candidates) {
    if (!ContactPoint.KINDS.includes(c.kind)) continue; // eslint-disable-line no-continue
    const value = String(c.value).slice(0, 500);
    const found = byKey.get(`${c.kind}:${value}`);
    const verification = c.verification && ContactPoint.VERIFICATION.includes(c.verification) ? c.verification : undefined;
    if (found) {
      if (found.status === 'rejected') continue; // eslint-disable-line no-continue
      const updates = { lastSeenAt: now };
      if ((RANK[c.confidence] || 0) > (RANK[found.confidence] || 0) && !found.confirmedByUserId) {
        Object.assign(updates, {
          confidence: c.confidence, source: c.source, sourceUrl: c.sourceUrl?.slice(0, 1000) || null, evidence: c.evidence?.slice(0, 2000) || null, researchRunId,
        });
      }
      if (verification && ['unverified', 'mx_ok', 'no_mx'].includes(found.verification)) updates.verification = verification;
      // eslint-disable-next-line no-await-in-loop
      await found.update(updates);
    } else {
      // eslint-disable-next-line no-await-in-loop
      const point = await ContactPoint.create({
        agencyOrganizationId: agencyId,
        organizationId: organization.id,
        kind: c.kind,
        value,
        url: c.url?.slice(0, 1000) || null,
        label: c.label?.slice(0, 200) || null,
        source: c.source,
        sourceUrl: c.sourceUrl?.slice(0, 1000) || null,
        evidence: c.evidence?.slice(0, 2000) || null,
        confidence: c.confidence,
        verification: verification || 'unverified',
        details: c.details || {},
        researchRunId,
        discoveredAt: now,
        lastSeenAt: now,
      });
      byKey.set(`${c.kind}:${value}`, point);
    }
  }
  await choosePrimaries(organization.id);
}

/** Picks a main entry per kind where none was chosen: the most certain, sendable one. */
async function choosePrimaries(organizationId, { transaction } = {}) {
  const points = await ContactPoint.findAll({ where: { organizationId, status: 'active' }, transaction });
  const byKind = {};
  for (const p of points) (byKind[p.kind] = byKind[p.kind] || []).push(p);
  for (const list of Object.values(byKind)) {
    if (list.some((p) => p.isPrimary)) continue; // eslint-disable-line no-continue
    const eligible = list
      .filter((p) => p.confidence === 'confirmed' || (p.confidence === 'likely' && !NEEDS_A_PERSON.includes(p.source)))
      .filter((p) => p.verification !== 'no_mx')
      .sort((a, b) => (RANK[b.confidence] - RANK[a.confidence]) || (b.details?.preferred ? 1 : 0) - (a.details?.preferred ? 1 : 0));
    // eslint-disable-next-line no-await-in-loop
    if (eligible[0]) await eligible[0].update({ isPrimary: true }, { transaction });
  }
}

// ---------------------------------------------------------------- mirroring

/**
 * Copies a chosen entry onto the business record for older code: the email
 * only when nobody typed one by hand (unless this one was typed by hand),
 * the Facebook page only into an empty field, other profiles into socialLinks.
 */
async function mirrorToOrganization(organization, point, { userId = null, byHand = false, transaction } = {}) {
  const detailsSource = { ...(organization.detailsSource || {}) };
  const updates = {};
  if (point.kind === 'email') {
    const manualEmail = ['manual', 'verified'].includes(detailsSource.email);
    if (byHand || !organization.email || (!manualEmail && organization.email !== point.value)) {
      updates.email = point.value;
      detailsSource.email = byHand ? 'manual' : 'discovered';
      const type = point.source === 'website' ? 'website' : (point.source === 'paste' || point.source === 'manual' ? (point.details?.sourceType || 'other') : 'other');
      updates.emailSources = emailSources.withSource(organization.emailSources, point.value, { type, url: point.sourceUrl || null, note: NEEDS_A_PERSON.includes(point.source) ? SOURCE_LABELS[point.source] : null }, { userId });
      updates.emailDiscovery = {
        ...(organization.emailDiscovery || {}), status: 'found', email: point.value, emailSource: byHand ? 'manual' : point.source, emailSourceUrl: point.sourceUrl || null, markedNoEmail: null, summary: byHand ? 'Added by hand.' : `Confirmed from ${SOURCE_LABELS[point.source] || point.source}.`,
      };
    }
  } else if (point.kind === 'facebook') {
    if (byHand || !organization.facebookUrl) {
      updates.facebookUrl = point.url || point.value;
      detailsSource.facebook = byHand ? 'manual' : 'linked_from_website';
    }
  } else if (SOCIAL_LINK_KINDS.includes(point.kind)) {
    const links = Array.isArray(organization.socialLinks) ? [...organization.socialLinks] : [];
    if (!links.some((l) => l.platform === point.kind)) {
      links.push({ platform: point.kind, url: point.url || point.value });
      updates.socialLinks = links;
    }
  }
  if (!Object.keys(updates).length) return;
  updates.detailsSource = detailsSource;
  await organization.update(updates, { transaction });
}

/** After a rejection: clears the business record's copy if it was this entry and came from research. */
async function unmirror(organization, point, { transaction } = {}) {
  const detailsSource = { ...(organization.detailsSource || {}) };
  const updates = {};
  if (point.kind === 'email' && organization.email === point.value && !['manual', 'verified'].includes(detailsSource.email)) {
    updates.email = null;
    delete detailsSource.email;
    updates.emailDiscovery = {
      ...(organization.emailDiscovery || {}), status: 'not_checked', email: null, summary: `${point.value} was marked as not theirs.`,
    };
  }
  if (point.kind === 'facebook' && (organization.facebookUrl || '').toLowerCase() === point.value && detailsSource.facebook !== 'manual') {
    updates.facebookUrl = null;
    delete detailsSource.facebook;
  }
  if (SOCIAL_LINK_KINDS.includes(point.kind) && Array.isArray(organization.socialLinks)) {
    const links = organization.socialLinks.filter((l) => String(l.url || '').toLowerCase() !== point.value);
    if (links.length !== organization.socialLinks.length) updates.socialLinks = links;
  }
  if (!Object.keys(updates).length) return;
  updates.detailsSource = detailsSource;
  await organization.update(updates, { transaction });
}

// ------------------------------------------------------------------ for people

async function loadBusiness(ctx, opportunityId) {
  const opportunity = await Opportunity.findOne({ where: { id: opportunityId, agencyOrganizationId: ctx.agencyId, deletedAt: null } });
  if (!opportunity) throw invalid('Lead not found', 404);
  const organization = await Organization.findOne({ where: { id: opportunity.organizationId, managingAgencyOrganizationId: ctx.agencyId } });
  if (!organization) throw invalid('Lead not found', 404);
  return { opportunity, organization };
}

function present(point) {
  return {
    id: point.id,
    kind: point.kind,
    value: point.value,
    url: point.url,
    label: point.label,
    source: point.source,
    sourceLabel: SOURCE_LABELS[point.source] || point.source,
    sourceUrl: point.sourceUrl,
    evidence: point.evidence,
    confidence: point.confidence,
    verification: point.verification,
    status: point.status,
    isPrimary: point.isPrimary,
    confirmed: Boolean(point.confirmedByUserId),
    confirmedAt: point.confirmedAt,
    hasCaptcha: point.kind === 'contact_form' ? Boolean(point.details?.hasCaptcha) : undefined,
    discoveredAt: point.discoveredAt,
  };
}

async function listForOrganization(organizationId) {
  const points = await ContactPoint.findAll({ where: { organizationId }, order: [['discoveredAt', 'ASC']] });
  return points
    .map(present)
    .sort((a, b) => (ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
      || ((b.status === 'active') - (a.status === 'active'))
      || ((b.isPrimary ? 1 : 0) - (a.isPrimary ? 1 : 0))
      || (RANK[b.confidence] - RANK[a.confidence]));
}

async function listForLead(ctx, opportunityId) {
  const { organization } = await loadBusiness(ctx, opportunityId);
  return { contactPoints: await listForOrganization(organization.id) };
}

/** confirm | reject | primary | restore on one entry. */
async function reviewPoint(ctx, opportunityId, pointId, action) {
  if (!['confirm', 'reject', 'primary', 'restore'].includes(action)) throw invalid('Unknown action');
  if (!/^[0-9a-f-]{36}$/i.test(String(pointId))) throw invalid('Not found', 404);
  const { organization } = await loadBusiness(ctx, opportunityId);
  await sequelize.transaction(async (transaction) => {
    const point = await ContactPoint.findOne({ where: { id: pointId, organizationId: organization.id }, transaction });
    if (!point) throw invalid('Not found', 404);
    if (action === 'reject') {
      await point.update({ status: 'rejected', isPrimary: false }, { transaction });
      await unmirror(organization, point, { transaction });
      await choosePrimaries(organization.id, { transaction });
      return;
    }
    if (action === 'restore') {
      if (point.status !== 'rejected') return;
      await point.update({ status: 'active' }, { transaction });
      await choosePrimaries(organization.id, { transaction });
      return;
    }
    if (point.status !== 'active') throw invalid('This one was set aside. Restore it first.');
    const updates = { confidence: 'confirmed', confirmedByUserId: ctx.userId, confirmedAt: new Date() };
    const makePrimary = action === 'primary' || !(await ContactPoint.count({ where: { organizationId: organization.id, kind: point.kind, status: 'active', isPrimary: true }, transaction }));
    if (makePrimary) {
      await ContactPoint.update({ isPrimary: false }, { where: { organizationId: organization.id, kind: point.kind }, transaction });
      updates.isPrimary = true;
    }
    await point.update(updates, { transaction });
    if (makePrimary) await mirrorToOrganization(organization, point, { userId: ctx.userId, byHand: action === 'primary', transaction });
  });
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: `research.contact_point_${action}`, targetType: 'Organization', targetId: organization.id, metadata: { contactPointId: pointId }, req: ctx.req,
  });
  return { contactPoints: await listForOrganization(organization.id) };
}

/** Normalises one typed entry; returns null when it isn't valid for its kind. */
function normalizeEntry(kind, raw) {
  const text = String(raw || '').trim();
  if (!text || text.length > 1000) return null;
  if (kind === 'email') {
    const email = text.toLowerCase().replace(/^mailto:/, '');
    return isEmail(email) && email.length <= 255 ? { kind, value: email, url: null, label: email } : null;
  }
  if (kind === 'phone') {
    const e164 = String(text).replace(/\D/g, '').length >= 10 ? toE164(text) : null;
    return e164 ? { kind, value: e164, url: `tel:${e164}`, label: text } : null;
  }
  if (kind === 'contact_form') {
    try {
      const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
      if (!['http:', 'https:'].includes(url.protocol)) return null;
      return {
        kind, value: url.href.toLowerCase().replace(/\/$/, ''), url: url.href, label: 'Contact form',
      };
    } catch { return null; }
  }
  const social = classifySocialUrl(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  if (social && social.kind === kind) {
    return {
      kind, value: social.url.toLowerCase(), url: social.url, label: social.handle ? `@${social.handle}` : social.url,
    };
  }
  return null;
}

const KIND_PROBLEMS = {
  email: 'That email address does not look valid.',
  phone: 'That phone number does not look complete.',
  facebook: 'That doesn’t look like a Facebook page address (facebook.com/…).',
  instagram: 'That doesn’t look like an Instagram profile (instagram.com/…).',
  contact_form: 'That doesn’t look like a web address.',
};

/** Saves entries a person found, as confirmed. Existing entries are confirmed instead of duplicated. */
async function saveByHand(ctx, organization, entries, { source, sourceType = null, sourceUrl = null }) {
  const saved = [];
  await sequelize.transaction(async (transaction) => {
    for (const entry of entries) {
      // eslint-disable-next-line no-await-in-loop
      let point = await ContactPoint.findOne({ where: { organizationId: organization.id, kind: entry.kind, value: entry.value }, transaction });
      const confirmed = {
        confidence: 'confirmed', confirmedByUserId: ctx.userId, confirmedAt: new Date(), status: 'active',
      };
      if (point) {
        // eslint-disable-next-line no-await-in-loop
        await point.update(confirmed, { transaction });
      } else {
        // eslint-disable-next-line no-await-in-loop
        point = await ContactPoint.create({
          agencyOrganizationId: ctx.agencyId, organizationId: organization.id, ...entry, source, sourceUrl, evidence: source === 'paste' ? 'Pasted by hand' : 'Added by hand', details: sourceType ? { sourceType } : {}, discoveredAt: new Date(), lastSeenAt: new Date(), ...confirmed,
        }, { transaction });
      }
      // eslint-disable-next-line no-await-in-loop
      const hasPrimary = await ContactPoint.count({ where: { organizationId: organization.id, kind: entry.kind, status: 'active', isPrimary: true }, transaction });
      if (!hasPrimary) {
        // eslint-disable-next-line no-await-in-loop
        await point.update({ isPrimary: true }, { transaction });
        // eslint-disable-next-line no-await-in-loop
        await mirrorToOrganization(organization, point, { userId: ctx.userId, byHand: true, transaction });
      }
      saved.push(point.id);
    }
  });
  return saved;
}

/** One entry typed in: { kind, value, sourceType?, sourceUrl? }. */
async function addByHand(ctx, opportunityId, input) {
  const kind = String(input.kind || '');
  if (!ContactPoint.KINDS.includes(kind) || kind === 'other') throw invalid('Choose what kind of contact this is.', 422, { field: 'kind' });
  const entry = normalizeEntry(kind, input.value);
  if (!entry) throw invalid(KIND_PROBLEMS[kind] || 'That doesn’t look right for this kind of contact.', 422, { field: 'value' });
  const sourceType = input.sourceType && emailSources.EMAIL_SOURCE_TYPES[input.sourceType] ? input.sourceType : null;
  let sourceUrl = null;
  if (input.sourceUrl) {
    try {
      const u = new URL(String(input.sourceUrl).trim());
      if (['http:', 'https:'].includes(u.protocol)) sourceUrl = u.href.slice(0, 1000);
    } catch { /* an unreadable link is just left off */ }
  }
  const { organization } = await loadBusiness(ctx, opportunityId);
  await saveByHand(ctx, organization, [entry], { source: 'manual', sourceType, sourceUrl });
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'research.contact_point_added', targetType: 'Organization', targetId: organization.id, metadata: { kind }, req: ctx.req,
  });
  return { contactPoints: await listForOrganization(organization.id) };
}

/**
 * "Paste anything": reads the text and, with save=false, returns what it
 * found for the person to check; with save=true, stores the chosen items
 * (keys "kind:value") as confirmed. A website fills an empty website field.
 */
async function pasteText(ctx, opportunityId, input) {
  const items = parsePastedText(input.text);
  if (!input.save) return { found: items };
  const chosen = Array.isArray(input.keys) ? new Set(input.keys.map(String)) : null;
  const picked = items.filter((i) => !chosen || chosen.has(`${i.kind}:${i.value}`));
  if (!picked.length) throw invalid('Nothing to save.');
  const { organization } = await loadBusiness(ctx, opportunityId);
  const sourceType = input.sourceType && emailSources.EMAIL_SOURCE_TYPES[input.sourceType] ? input.sourceType : null;
  const website = picked.find((i) => i.kind === 'website');
  if (website && !organization.website) {
    await organization.update({ website: website.url.slice(0, 500), detailsSource: { ...(organization.detailsSource || {}), website: 'manual' } });
  }
  await saveByHand(ctx, organization, picked.filter((i) => i.kind !== 'website'), { source: 'paste', sourceType });
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'research.contact_points_pasted', targetType: 'Organization', targetId: organization.id, metadata: { kinds: picked.map((i) => i.kind) }, req: ctx.req,
  });
  return { found: items, contactPoints: await listForOrganization(organization.id) };
}

module.exports = {
  saveCandidates,
  choosePrimaries,
  listForOrganization,
  listForLead,
  reviewPoint,
  addByHand,
  pasteText,
  normalizeEntry,
  present,
};
