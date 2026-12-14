'use strict';

/**
 * Leadzaro V2 Phase 2 (ADR 0019), security-critical parts only: the draft
 * guardrails, server-side access to findings and brands, and the template
 * fallback when AI is off or fails.
 */
// AI is off in tests (see helpers/noPaidApis.js); the AI path below uses a stub.
const request = require('supertest');
const app = require('../app');
const { sequelize, Finding, Brand } = require('../models');
const { flushBackgroundWork } = require('../core/jobs/background');
const ai = require('../core/integrations/ai/aiAdapter');
const { checkDraft } = require('../modules/sales/aiDraftService');
const { checksFromResearch } = require('../modules/research/findingsService');
const { outreachPriority } = require('../core/crm/scoring');
const { createOrganization, createRoleAssignedMember, loginAs } = require('./helpers/factory');

afterAll(async () => {
  await flushBackgroundWork();
  await sequelize.close();
});

let agency;
let otherAgency;
const people = {};

async function member(name, roleKeys, org = agency) {
  const { user, password } = await createRoleAssignedMember(sequelize.models, { organizationId: org.id, roleKeys });
  const login = await loginAs(app, user.email, password);
  const call = (method, url, body) => {
    const req = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${login.token}`).set('X-Organization-Id', org.id);
    return body ? req.send(body) : req;
  };
  people[name] = { user, call };
  return people[name];
}

beforeAll(async () => {
  agency = await createOrganization(sequelize.models, { type: 'agency' });
  otherAgency = await createOrganization(sequelize.models, { type: 'agency' });
  await member('sales', ['sales_representative']);
  await member('qualifier', ['lead_qualifier']);
  await member('admin', ['administrator']);
  await member('outsider', ['administrator'], otherAgency);
});

describe('Draft guardrails', () => {
  const catalogue = [{ name: 'Website Build', priceCents: 9900, billing: 'monthly' }];
  const base = (body, extra = {}) => ({
    email: { subject: 'Hi', body }, facebook: '', instagram: '', contact_form: '', ...extra,
  });

  test('flags prices not in the price list, promises, other people’s emails and extra links', () => {
    const { warnings } = checkDraft(base('It is $49/month, guaranteed 50% more calls. Write boss@other.example or see https://a.example and https://b.example.'), {
      catalogue, allowedEmails: ['me@us.example'], allowedHosts: ['us.example'], brandName: 'Us',
    });
    const all = warnings.join('\n');
    expect(all).toMatch(/\$49/);
    expect(all).toMatch(/promise/);
    expect(all).toMatch(/boss@other\.example/);
    expect(all).toMatch(/more than one link/);
    expect(all).toMatch(/a\.example/);
  });

  test('a listed price, your own address and your own link pass; the opt-out line is added once', () => {
    const clean = checkDraft(base('Plans start at $99/month. Reply to me@us.example or see https://us.example.'), {
      catalogue, allowedEmails: ['me@us.example'], allowedHosts: ['us.example'],
    });
    expect(clean.warnings).toEqual([]);
    expect(clean.email.body).toMatch(/no thanks/);
    const already = checkDraft(base('Hello. No worries if not.'), { catalogue });
    expect(already.email.body).toBe('Hello. No worries if not.');
  });

  test('a sign-off the model added is removed, since the signature is appended', () => {
    const { email } = checkDraft(base('Hello,\n\nWould that help?\n\nThanks,\nJared'), { catalogue, senderNames: ['Jared Finn', 'Jared'] });
    expect(email.body).toBe(`Hello,\n\nWould that help?\n\n${'If this isn’t for you, just reply “no thanks” and I won’t follow up.'}`);
    const kept = checkDraft(base('Hello,\n\nThanks for reading.'), { catalogue, senderNames: ['Jared'] });
    expect(kept.email.body.startsWith('Hello,\n\nThanks for reading.')).toBe(true);
  });

  test('links in direct messages and bracket placeholders are flagged', () => {
    const { warnings } = checkDraft(base('Hi [Name],', { instagram: 'see https://x.example' }), { catalogue });
    expect(warnings.join('\n')).toMatch(/direct message contains a link/);
    expect(warnings.join('\n')).toMatch(/placeholder/);
  });
});

describe('Checks say only what was seen', () => {
  test('a blocked site produces no findings; a failed load is only "possible"', () => {
    expect(checksFromResearch({ category: 'Cafe' }, { website: { status: 'blocked', url: 'https://x.example' }, candidates: [] })).toEqual([]);
    const failed = checksFromResearch({ category: 'Cafe' }, { website: { status: 'failed', url: 'https://x.example' }, candidates: [] });
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ category: 'site_unreachable', confidence: 'possible' });
  });

  test('priority explains itself and is zero for do-not-contact', () => {
    const p = outreachPriority({
      findings: [{ category: 'no_website', label: 'No website', priority: 30, confidence: 'likely', status: 'suggested', suggestedService: 'Website Build' }],
      contactPoints: [{ kind: 'email', value: 'owner@gmail.com', confidence: 'likely', status: 'active' }],
    });
    expect(p.score).toBeGreaterThan(50);
    expect(p.reasons).toEqual(['No website', 'Public email address', 'Fits Website Build']);
    expect(outreachPriority({ doNotContact: true }).score).toBe(0);
  });
});

describe('Findings and drafts: server-side access', () => {
  let leadId;
  let findingId;

  beforeAll(async () => {
    const res = await people.sales.call('post', '/sales/leads', { leadData: { name: 'Findings Check Deli', city: 'Nyack', state: 'NY' }, confirmNew: true });
    expect(res.status).toBe(200);
    leadId = res.body.data.opportunityId;
    await flushBackgroundWork();
  });

  test('sales can list, add, dismiss and restore findings; priority comes with them', async () => {
    const added = await people.sales.call('post', `/sales/leads/${leadId}/findings`, { observation: 'Their menu is a photo on Facebook', category: 'no_online_ordering' }).expect(200);
    const mine = added.body.data.findings.find((f) => f.source === 'employee');
    expect(mine).toMatchObject({ status: 'confirmed', category: 'no_online_ordering' });
    expect(added.body.data.priority.reasons.length).toBeGreaterThan(0);
    findingId = mine.id;
    await people.sales.call('post', `/sales/leads/${leadId}/findings/${findingId}/dismiss`).expect(200);
    expect((await Finding.findByPk(findingId)).status).toBe('dismissed');
    await people.sales.call('post', `/sales/leads/${leadId}/findings/${findingId}/restore`).expect(200);
    await people.sales.call('post', `/sales/leads/${leadId}/findings/${findingId}/delete`).expect(422);
    await people.sales.call('post', `/sales/leads/${leadId}/findings`, { observation: '' }).expect(422);
  });

  test('a qualifier not on this lead, and another agency, get nothing', async () => {
    await people.qualifier.call('get', `/sales/leads/${leadId}/findings`).expect(404);
    await people.qualifier.call('post', `/sales/leads/${leadId}/findings`, { observation: 'x' }).expect(404);
    await people.outsider.call('get', `/sales/leads/${leadId}/findings`).expect(404);
    await people.outsider.call('post', `/sales/leads/${leadId}/findings/${findingId}/confirm`).expect(404);
  });

  test('with AI off the draft is the standard template', async () => {
    const res = await people.sales.call('post', `/sales/leads/${leadId}/draft-intro`, {}).expect(200);
    expect(res.body.data.origin).toBe('template');
    expect(res.body.data.channels).toBeNull();
  });

  test('when the AI call fails the template is used and the reason is shown; a good AI draft is checked and stored', async () => {
    const real = { configured: ai.configured, structured: ai.structured };
    try {
      ai.configured = () => true;
      ai.structured = async () => ({ ok: false, reason: 'budget' });
      const fallback = await people.sales.call('post', `/sales/leads/${leadId}/draft-intro`, { regenerate: true }).expect(200);
      expect(fallback.body.data.origin).toBe('template');
      expect(fallback.body.data.warnings[0]).toMatch(/budget/);

      ai.structured = async (args) => {
        expect(args.task).toBe('draft');
        return {
          ok: true,
          model: 'test-model',
          costMicros: 0,
          data: {
            email: { subject: 'An idea for Findings Check Deli', body: 'Hi there,\n\nOnly $5 for everything.' }, facebook: 'Hi!', instagram: '', contact_form: '', usedFindingIds: [findingId, 'not-a-real-id'], notes: '',
          },
        };
      };
      const res = await people.sales.call('post', `/sales/leads/${leadId}/draft-intro`, { regenerate: true }).expect(200);
      expect(res.body.data).toMatchObject({ origin: 'ai', usedFindingIds: [findingId] });
      expect(res.body.data.warnings.join('\n')).toMatch(/\$5/);
      expect(res.body.data.body).toMatch(/no thanks/);
      expect(res.body.data.channels.facebook).toBe(''); // no Facebook page on file, so no Facebook draft
    } finally {
      Object.assign(ai, real);
    }
  });
});

describe('Brands: admins edit, everyone else reads', () => {
  let brandId;

  test('an administrator creates and edits a brand; bad input is refused', async () => {
    const created = await people.admin.call('post', '/sales/brands', { name: 'CannaOS Test', services: [{ name: 'Dispensary app', priceCents: 4900, billing: 'monthly' }] }).expect(200);
    brandId = created.body.data.brand.id;
    expect(created.body.data.brand.services[0]).toMatchObject({ key: 'dispensary_app', priceCents: 4900 });
    await people.admin.call('put', `/sales/brands/${brandId}`, { senders: ['not-an-email'] }).expect(422);
    await people.admin.call('put', `/sales/brands/${brandId}`, { voice: 'Plain and friendly.' }).expect(200);
    await people.admin.call('post', '/sales/brands', { name: 'CannaOS Test' }).expect(409);
  });

  test('sales can read brands but not change them; another agency can’t touch them', async () => {
    const listed = await people.sales.call('get', '/sales/brands').expect(200);
    expect(listed.body.data.brands.some((b) => b.id === brandId)).toBe(true);
    await people.sales.call('put', `/sales/brands/${brandId}`, { name: 'Renamed' }).expect(403);
    await people.sales.call('post', '/sales/brands', { name: 'Mine' }).expect(403);
    await people.outsider.call('put', `/sales/brands/${brandId}`, { name: 'Taken' }).expect(404);
    expect((await Brand.findByPk(brandId)).name).toBe('CannaOS Test');
  });

  test('a lead can only be moved to its own agency’s active brand', async () => {
    const lead = await people.sales.call('post', '/sales/leads', { leadData: { name: 'Brand Check Shop', city: 'Nyack', state: 'NY' }, confirmNew: true }).expect(200);
    const id = lead.body.data.opportunityId;
    await flushBackgroundWork();
    await people.sales.call('put', `/sales/leads/${id}/brand`, { brandId }).expect(200);
    const foreign = await Brand.create({ agencyOrganizationId: otherAgency.id, key: 'other', name: 'Other' });
    await people.sales.call('put', `/sales/leads/${id}/brand`, { brandId: foreign.id }).expect(404);
    await people.qualifier.call('put', `/sales/leads/${id}/brand`, { brandId }).expect(403);
  });
});
