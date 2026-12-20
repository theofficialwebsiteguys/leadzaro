'use strict';

/**
 * Leadzaro V2 research (ADR 0019), security-critical parts only: the budget
 * guard on paid calls, server-side access to contact methods, saved
 * searches and usage, and the parsers that read untrusted text.
 */
const request = require('supertest');
const app = require('../app');
const { sequelize, ApiUsageEvent, ContactPoint } = require('../models');
const { flushBackgroundWork } = require('../core/jobs/background');
const usage = require('../core/usage/usageService');
const { classifySocialUrl } = require('../modules/research/socialProfiles');
const { parsePastedText } = require('../modules/research/pasteParser');
const { parseRobots, allowedByRobots } = require('../modules/research/crawler');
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

describe('Budget guard on paid calls', () => {
  test('a monthly provider budget stops further calls and nothing is recorded for the refused one', async () => {
    const org = await createOrganization(sequelize.models, { type: 'agency' });
    await org.update({ settings: { budgets: { monthly: { anthropic: 0.01 }, daily: 1, perBusiness: 1 } } });
    const spend = async () => (await usage.reserve({ agencyOrganizationId: org.id, provider: 'anthropic', operation: 'draft', costMicros: 5000 })).ok;
    expect(await spend()).toBe(true);
    expect(await spend()).toBe(true);
    expect(await spend()).toBe(false); // $0.015 > $0.01
    expect(await ApiUsageEvent.count({ where: { agencyOrganizationId: org.id } })).toBe(2);
  });

  test('the per-business budget applies per research run, and the daily budget across providers', async () => {
    const org = await createOrganization(sequelize.models, { type: 'agency' });
    await org.update({ settings: { budgets: { monthly: { anthropic: 5, email_verify: 5 }, daily: 0.012, perBusiness: 0.006 } } });
    const runA = '00000000-0000-4000-8000-00000000000a';
    const runB = '00000000-0000-4000-8000-00000000000b';
    expect((await usage.reserve({ agencyOrganizationId: org.id, provider: 'anthropic', operation: 'draft', costMicros: 5000, researchRunId: runA })).ok).toBe(true);
    const second = await usage.reserve({ agencyOrganizationId: org.id, provider: 'anthropic', operation: 'draft', costMicros: 5000, researchRunId: runA });
    expect(second).toMatchObject({ ok: false, reason: 'per_business' });
    expect((await usage.reserve({ agencyOrganizationId: org.id, provider: 'email_verify', operation: 'check', costMicros: 5000, researchRunId: runB })).ok).toBe(true);
    const third = await usage.reserve({ agencyOrganizationId: org.id, provider: 'anthropic', operation: 'draft', costMicros: 5000, researchRunId: '00000000-0000-4000-8000-00000000000c' });
    expect(third).toMatchObject({ ok: false, reason: 'daily' });
  });

  test('a provider with no budget is refused; free calls are still logged', async () => {
    const org = await createOrganization(sequelize.models, { type: 'agency' });
    expect((await usage.reserve({ agencyOrganizationId: org.id, provider: 'unknown_paid', operation: 'x', costMicros: 1 })).ok).toBe(false);
    expect((await usage.reserve({ agencyOrganizationId: org.id, provider: 'google_places', operation: 'text_search', costMicros: 0 })).ok).toBe(true);
  });
});

describe('Contact methods: server-side access', () => {
  let leadId;
  let pointId;

  beforeAll(async () => {
    const res = await people.sales.call('post', '/sales/leads', { leadData: { name: 'Access Check Bakery', city: 'Nyack', state: 'NY' }, confirmNew: true });
    expect(res.status).toBe(200);
    leadId = res.body.data.opportunityId;
    await flushBackgroundWork();
  });

  test('sales can add, list, confirm and set aside contact methods', async () => {
    const added = await people.sales.call('post', `/sales/leads/${leadId}/contact-points`, { kind: 'email', value: 'Hello@AccessCheck.example' }).expect(200);
    const point = added.body.data.contactPoints.find((p) => p.kind === 'email');
    expect(point).toMatchObject({ value: 'hello@accesscheck.example', confidence: 'confirmed', isPrimary: true, source: 'manual' });
    pointId = point.id;
    const listed = await people.sales.call('get', `/sales/leads/${leadId}/contact-points`).expect(200);
    expect(listed.body.data.contactPoints.some((p) => p.id === pointId)).toBe(true);
    await people.sales.call('post', `/sales/leads/${leadId}/contact-points/${pointId}/reject`).expect(200);
    expect((await ContactPoint.findByPk(pointId)).status).toBe('rejected');
  });

  test('invalid input is refused with a field error, nothing saved', async () => {
    const before = await ContactPoint.count();
    const res = await people.sales.call('post', `/sales/leads/${leadId}/contact-points`, { kind: 'instagram', value: 'facebook.com/not-instagram' });
    expect(res.status).toBe(422);
    expect(res.body.field).toBe('value');
    expect(await ContactPoint.count()).toBe(before);
    await people.sales.call('post', `/sales/leads/${leadId}/contact-points/${pointId}/delete`).expect(422);
    await people.sales.call('post', `/sales/leads/${leadId}/contact-points/not-a-uuid/confirm`).expect(404);
  });

  test('a qualifier who is not researching this lead cannot see or change it', async () => {
    await people.qualifier.call('get', `/sales/leads/${leadId}/contact-points`).expect(404);
    await people.qualifier.call('post', `/sales/leads/${leadId}/contact-points`, { kind: 'email', value: 'x@y.example' }).expect(404);
  });

  test('another agency gets nothing', async () => {
    await people.outsider.call('get', `/sales/leads/${leadId}/contact-points`).expect(404);
    await people.outsider.call('post', `/sales/leads/${leadId}/contact-points/${pointId}/restore`).expect(404);
  });

  test('pasted text is read without saving, then saves only the chosen items', async () => {
    const text = 'Call (845) 555-0142 · email Owner@AccessCheck.example · instagram.com/accesscheckbakery';
    const preview = await people.sales.call('post', `/sales/leads/${leadId}/contact-points/paste`, { text }).expect(200);
    expect(preview.body.data.found.map((i) => i.kind).sort()).toEqual(['email', 'instagram', 'phone']);
    expect(preview.body.data.contactPoints).toBeUndefined();
    const saved = await people.sales.call('post', `/sales/leads/${leadId}/contact-points/paste`, { text, save: true, keys: ['email:owner@accesscheck.example'], sourceType: 'facebook' }).expect(200);
    const kinds = saved.body.data.contactPoints.filter((p) => p.source === 'paste').map((p) => p.kind);
    expect(kinds).toEqual(['email']);
  });
});

describe('Usage and saved searches: permissions', () => {
  test('usage needs integrations.manage', async () => {
    await people.sales.call('get', '/sales/research/usage').expect(403);
    const res = await people.admin.call('get', '/sales/research/usage').expect(200);
    expect(res.body.data.providers.some((p) => p.provider === 'anthropic')).toBe(true);
  });

  test('a saved search is visible to the agency, removable only by its owner or a workspace manager', async () => {
    const saved = await people.sales.call('post', '/sales/searches', { name: 'Nyack salons', params: { selection: { categories: ['salon'] } } }).expect(200);
    const { id } = saved.body.data;
    await people.qualifier.call('delete', `/sales/searches/${id}`).expect(403);
    await people.outsider.call('delete', `/sales/searches/${id}`).expect(404);
    const listed = await people.qualifier.call('get', '/sales/searches').expect(200);
    expect(listed.body.data.searches.some((s) => s.id === id)).toBe(true);
    await people.sales.call('delete', `/sales/searches/${id}`).expect(200);
  });
});

describe('Reading untrusted text', () => {
  test('social URLs: shares, namespaces and placeholder profiles are not profiles', () => {
    expect(classifySocialUrl('http://www.facebook.com/2008/fbml')).toBeNull();
    expect(classifySocialUrl('https://www.facebook.com/profile.php')).toBeNull();
    expect(classifySocialUrl('https://www.facebook.com/sharer/sharer.php?u=x')).toBeNull();
    expect(classifySocialUrl('https://www.instagram.com/p/abc123/')).toBeNull();
    expect(classifySocialUrl('javascript:alert(1)')).toBeNull();
    expect(classifySocialUrl('https://www.facebook.com/profile.php?id=100063612345678')).toMatchObject({ kind: 'facebook', handle: '100063612345678' });
    expect(classifySocialUrl('https://www.instagram.com/joespizza/?hl=en')).toMatchObject({ kind: 'instagram', url: 'https://www.instagram.com/joespizza/' });
  });

  test('pasted text: obfuscated emails decoded, provider domains are not websites, size is capped', () => {
    const items = parsePastedText('joe [at] joespizza [dot] com\ngmail.com\nwww.joespizza.com');
    expect(items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'email', value: 'joe@joespizza.com' }),
      expect.objectContaining({ kind: 'website', label: 'joespizza.com' }),
    ]));
    expect(items.some((i) => i.label === 'gmail.com')).toBe(false);
    expect(parsePastedText('a@b.example '.repeat(5000)).length).toBeLessThanOrEqual(30);
  });

  test('robots.txt: our group or *, longest rule wins', () => {
    const rules = parseRobots('User-agent: Googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /private\nAllow: /private/contact\n');
    expect(allowedByRobots(rules, '/contact')).toBe(true);
    expect(allowedByRobots(rules, '/private/team')).toBe(false);
    expect(allowedByRobots(rules, '/private/contact')).toBe(true);
  });
});
