'use strict';

const { Brand, Opportunity, OutreachActivity } = require('../../models');
const { recordAudit } = require('../../core/audit/auditService');
const { invalid, assertNoSecrets, isUniqueViolation } = require('../sales/salesCommon');

/**
 * Brands (Leadzaro V2, ADR 0019): who outreach is from — e.g. The Official
 * Website Guys or CannaOS. A deal belongs to one brand, and its drafts,
 * prices and allowed senders come only from that brand.
 *
 * Prices: a brand's own services list is the catalogue. While a brand has
 * none yet, the agency's Sales kit services are used, so drafts never
 * mention a price that isn't written down somewhere by a person.
 */

const BILLING = ['one_time', 'monthly', 'yearly'];
const CHANNELS = ['email', 'facebook', 'instagram', 'contact_form'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function present(b) {
  return {
    id: b.id,
    key: b.key,
    name: b.name,
    isDefault: b.isDefault,
    status: b.status,
    website: b.website,
    description: b.description,
    voice: b.voice,
    signature: b.signature,
    senders: b.senders || [],
    services: b.services || [],
    targetIndustries: b.targetIndustries || [],
    examples: b.examples || [],
    updatedAt: b.updatedAt,
  };
}

async function list(ctx) {
  const rows = await Brand.findAll({ where: { agencyOrganizationId: ctx.agencyId }, order: [['isDefault', 'DESC'], ['name', 'ASC']] });
  return { brands: rows.map(present) };
}

function text(value, max, label) {
  const t = String(value ?? '').trim();
  if (t.length > max) throw invalid(`${label}: keep it under ${max.toLocaleString()} characters.`, 422, { field: label });
  assertNoSecrets(t, label);
  return t || null;
}

/** Validates the editable fields; anything not sent is left as it is. */
function clean(input) {
  const out = {};
  if (input.name !== undefined) {
    out.name = text(input.name, 150, 'Name');
    if (!out.name) throw invalid('Give the brand a name.', 422, { field: 'name' });
  }
  if (input.website !== undefined) {
    const w = text(input.website, 500, 'Website');
    if (w && !/^https?:\/\/[^\s]+$/i.test(w)) throw invalid('Website must start with http:// or https://', 422, { field: 'website' });
    out.website = w;
  }
  if (input.description !== undefined) out.description = text(input.description, 2000, 'Description');
  if (input.voice !== undefined) out.voice = text(input.voice, 2000, 'Voice');
  if (input.signature !== undefined) out.signature = text(input.signature, 1000, 'Signature');
  if (input.status !== undefined) {
    if (!Brand.STATUSES.includes(input.status)) throw invalid('Unknown status', 422, { field: 'status' });
    out.status = input.status;
  }
  if (input.senders !== undefined) {
    const senders = (Array.isArray(input.senders) ? input.senders : []).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean);
    if (senders.length > 10) throw invalid('Up to 10 sender addresses.', 422, { field: 'senders' });
    const bad = senders.find((s) => !EMAIL.test(s) || s.length > 255);
    if (bad) throw invalid(`“${bad}” isn’t an email address.`, 422, { field: 'senders' });
    out.senders = [...new Set(senders)];
  }
  if (input.services !== undefined) {
    const services = Array.isArray(input.services) ? input.services : [];
    if (services.length > 20) throw invalid('Up to 20 services.', 422, { field: 'services' });
    out.services = services.map((s, i) => {
      const name = text(s?.name, 120, 'Service name');
      if (!name) throw invalid(`Service ${i + 1} needs a name.`, 422, { field: 'services' });
      const cents = s?.priceCents === null || s?.priceCents === '' || s?.priceCents === undefined ? null : Number(s.priceCents);
      if (cents !== null && (!Number.isInteger(cents) || cents < 0 || cents > 100000000)) throw invalid(`Check the price of “${name}”.`, 422, { field: 'services' });
      const billing = BILLING.includes(s?.billing) ? s.billing : 'one_time';
      const key = String(s?.key || name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || `service_${i + 1}`;
      return {
        key, name, priceCents: cents, billing, description: text(s?.description, 500, 'Service description'),
      };
    });
  }
  if (input.targetIndustries !== undefined) {
    const list = (Array.isArray(input.targetIndustries) ? input.targetIndustries : []).map((s) => text(s, 80, 'Industry')).filter(Boolean);
    if (list.length > 30) throw invalid('Up to 30 industries.', 422, { field: 'targetIndustries' });
    out.targetIndustries = list;
  }
  if (input.examples !== undefined) {
    const list = Array.isArray(input.examples) ? input.examples : [];
    if (list.length > 10) throw invalid('Up to 10 example messages.', 422, { field: 'examples' });
    out.examples = list.map((e) => ({
      channel: CHANNELS.includes(e?.channel) ? e.channel : 'email',
      category: text(e?.category, 40, 'Example category'),
      text: text(e?.text, 3000, 'Example message'),
    })).filter((e) => e.text);
  }
  return out;
}

async function create(ctx, input) {
  const fields = clean({ ...input, name: input.name ?? '' });
  const key = String(input.key || fields.name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
  if (!key) throw invalid('Give the brand a name.', 422, { field: 'name' });
  try {
    const brand = await Brand.create({ agencyOrganizationId: ctx.agencyId, key, ...fields });
    await recordAudit({
      organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'brands.created', targetType: 'Brand', targetId: brand.id, req: ctx.req,
    });
    return { brand: present(brand) };
  } catch (err) {
    if (isUniqueViolation(err)) throw invalid('A brand with that name already exists.', 409, { field: 'name' });
    throw err;
  }
}

async function update(ctx, brandId, input) {
  if (!/^[0-9a-f-]{36}$/i.test(String(brandId))) throw invalid('Brand not found', 404);
  const brand = await Brand.findOne({ where: { id: brandId, agencyOrganizationId: ctx.agencyId } });
  if (!brand) throw invalid('Brand not found', 404);
  const fields = clean(input);
  if (input.isDefault === true && !brand.isDefault) {
    await Brand.update({ isDefault: false }, { where: { agencyOrganizationId: ctx.agencyId } });
    fields.isDefault = true;
  }
  if (brand.isDefault && fields.status === 'inactive') throw invalid('Make another brand the default before turning this one off.', 409);
  await brand.update(fields);
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'brands.updated', targetType: 'Brand', targetId: brand.id, metadata: { fields: Object.keys(fields) }, req: ctx.req,
  });
  return { brand: present(brand) };
}

/** The brand a deal is worked under: its own, else the agency's default. */
async function brandFor(agencyId, opportunity) {
  if (opportunity?.brandId) {
    const own = await Brand.findOne({ where: { id: opportunity.brandId, agencyOrganizationId: agencyId } });
    if (own) return own;
  }
  return Brand.findOne({ where: { agencyOrganizationId: agencyId, status: 'active' }, order: [['isDefault', 'DESC'], ['createdAt', 'ASC']] });
}

/** Services with prices a draft may mention: the brand's, else the Sales kit's. */
function catalogue(brand, agencySettings) {
  const own = (brand?.services || []).filter((s) => s?.name);
  if (own.length) return own;
  const kit = agencySettings?.salesKit?.services;
  return (Array.isArray(kit) ? kit : []).filter((s) => s?.name).map((s, i) => ({
    key: String(s.key || s.name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || `service_${i + 1}`,
    name: s.name,
    priceCents: Number.isInteger(s.priceCents) ? s.priceCents : null,
    billing: BILLING.includes(s.billing) ? s.billing : 'one_time',
    description: s.description || null,
  }));
}

async function setLeadBrand(ctx, opportunityId, brandId) {
  const opportunity = await Opportunity.findOne({ where: { id: opportunityId, agencyOrganizationId: ctx.agencyId, deletedAt: null } });
  if (!opportunity) throw invalid('Lead not found', 404);
  if (!/^[0-9a-f-]{36}$/i.test(String(brandId))) throw invalid('Brand not found', 404);
  const brand = await Brand.findOne({ where: { id: brandId, agencyOrganizationId: ctx.agencyId, status: 'active' } });
  if (!brand) throw invalid('Brand not found', 404);
  await opportunity.update({ brandId: brand.id });
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'brands.lead_brand_set', targetType: 'Opportunity', targetId: opportunity.id, metadata: { brandId: brand.id }, req: ctx.req,
  });
  return { brandId: brand.id, brandName: brand.name };
}

/**
 * The learning loop (V2 Phase 5): a message that worked (they replied) is
 * saved, by a manager, as an approved example for the deal's brand. The AI
 * drafts read the newest examples first. The signature is stripped, since
 * it is added to every draft anyway; at most 10 examples are kept.
 */
async function saveExample(ctx, opportunityId, activityId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(activityId))) throw invalid('Message not found', 404);
  const opportunity = await Opportunity.findOne({ where: { id: opportunityId, agencyOrganizationId: ctx.agencyId, deletedAt: null } });
  if (!opportunity) throw invalid('Lead not found', 404);
  const activity = await OutreachActivity.findOne({
    where: {
      id: activityId, opportunityId: opportunity.id, organizationId: ctx.agencyId, direction: 'outbound',
    },
  });
  if (!activity) throw invalid('Message not found', 404);
  let message = String(activity.body || activity.note || '').replace(/\r\n/g, '\n').trim();
  if (!message) throw invalid('That message has no text to learn from.', 409);
  const brand = await brandFor(ctx.agencyId, opportunity);
  if (!brand) throw invalid('This lead has no brand yet. Pick one first.', 409);
  const signature = String(brand.signature || '').trim();
  if (signature && message.endsWith(signature)) message = message.slice(0, -signature.length).trim();
  message = message.replace(/^(Facebook|Instagram|Contact form) message: /, '').slice(0, 3000);
  const channel = CHANNELS.includes(activity.channel) ? activity.channel : 'email';
  const text = channel === 'email' && activity.subject ? `Subject: ${activity.subject}\n\n${message}` : message;
  const examples = [{ channel, category: 'worked', text }, ...(brand.examples || []).filter((e) => e.text !== text)].slice(0, 10);
  await brand.update({ examples });
  await recordAudit({
    organizationId: ctx.agencyId, actorUserId: ctx.userId, action: 'brand.example_saved', targetType: 'Brand', targetId: brand.id, metadata: { activityId }, req: ctx.req,
  });
  return { saved: true, brand: brand.name, count: examples.length };
}

module.exports = {
  list, create, update, brandFor, catalogue, setLeadBrand, present, BILLING, saveExample,
};
