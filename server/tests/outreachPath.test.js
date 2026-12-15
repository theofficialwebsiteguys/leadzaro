'use strict';

/**
 * One path to Reach out (ADR 0021): a business added from Find is researched,
 * then it is ready (it has a way to be reached) or it needs a contact. Find,
 * the Businesses list and the Reach out queue all use the same rules. A business
 * that Reach out sent back for research goes back once it has a contact.
 * No email is sent and no paid API is called.
 */
const request = require('supertest');
const app = require('../app');
const { sequelize, Opportunity, Organization, ContactPoint } = require('../models');
const { flushBackgroundWork } = require('../core/jobs/background');
const { createOrganization, createRoleAssignedMember, loginAs } = require('./helpers/factory');

afterAll(async () => {
  await flushBackgroundWork();
  await sequelize.close();
});

let agency;
const people = {};
let n = 0;

async function member(name, roleKeys, org) {
  const { user, password } = await createRoleAssignedMember(sequelize.models, { organizationId: org.id, roleKeys });
  const login = await loginAs(app, user.email, password);
  const call = (method, url, body) => {
    const req = request(app)[method](`/api/v1/sales${url}`).set('Authorization', `Bearer ${login.token}`).set('X-Organization-Id', org.id);
    return body ? req.send(body) : req;
  };
  people[name] = { user, call };
}

/** Adds a business the way Find does, and lets its research finish (nothing to find in tests). */
async function addBusiness() {
  n += 1;
  const res = await people.sales.call('post', '/leads', { leadData: { name: `Path Bakery ${n}`, city: 'Nyack', state: 'NY' }, confirmNew: true });
  expect(res.status).toBe(200);
  await flushBackgroundWork();
  const opp = await Opportunity.findByPk(res.body.data.opportunityId);
  await Organization.update({ emailDiscovery: { status: 'not_found', checkedAt: new Date().toISOString() } }, { where: { id: opp.organizationId } });
  return opp;
}

const addWay = (opp, kind = 'email') => ContactPoint.create({
  agencyOrganizationId: agency.id,
  organizationId: opp.organizationId,
  kind,
  value: kind === 'email' ? `hello${n}@pathbakery.test` : `facebook.com/pathbakery${n}`,
  url: kind === 'email' ? null : `https://facebook.com/pathbakery${n}`,
  confidence: 'confirmed',
});

const statusOf = async (opp) => {
  const res = await people.sales.call('get', `/leads/contact-status?ids=${opp.id}`).expect(200);
  return res.body.data[opp.id].outreach;
};
const listIds = async (contact) => {
  const res = await people.sales.call('get', `/leads?contact=${contact}&owner=me&limit=100`).expect(200);
  return res.body.data.items.map((i) => i.opportunityId);
};

beforeAll(async () => {
  agency = await createOrganization(sequelize.models, { type: 'agency' });
  await member('sales', ['sales_representative'], agency);
  await member('qualifier', ['lead_qualifier'], agency);
  const other = await createOrganization(sequelize.models, { type: 'agency' });
  await member('outsider', ['sales_representative'], other);
});

describe('Where an added business stands', () => {
  let none; let withEmail; let contacted;

  beforeAll(async () => {
    none = await addBusiness();
    withEmail = await addBusiness();
    await addWay(withEmail);
    contacted = await addBusiness();
    await addWay(contacted, 'facebook');
    await people.sales.call('post', `/leads/${contacted.id}/outcomes`, { channel: 'facebook', outcome: 'sent', idempotencyKey: `path-${contacted.id}` }).expect(200);
  });

  test('research status reports needs a contact, ready (with the ways), or contacted', async () => {
    expect((await statusOf(none)).state).toBe('needs_contact');
    const ready = await statusOf(withEmail);
    expect(ready.state).toBe('ready');
    expect(ready.ways).toEqual(['email']);
    expect((await statusOf(contacted)).state).toBe('contacted');
  });

  test('a business still being researched is not counted as needing a contact', async () => {
    const checking = await addBusiness();
    await Organization.update({ emailDiscovery: { status: 'checking', startedAt: new Date().toISOString() } }, { where: { id: checking.organizationId } });
    expect((await statusOf(checking)).state).toBe('researching');
    expect(await listIds('researching')).toContain(checking.id);
    expect(await listIds('needs_contact')).not.toContain(checking.id);
    await Organization.update({ emailDiscovery: { status: 'not_found' } }, { where: { id: checking.organizationId } });
  });

  test('the Businesses list filters by the same states, and every row says where it stands', async () => {
    const ready = await listIds('ready');
    expect(ready).toContain(withEmail.id);
    expect(ready).not.toContain(none.id);
    expect(ready).not.toContain(contacted.id);
    expect(await listIds('needs_contact')).toEqual(expect.arrayContaining([none.id]));
    expect(await listIds('contacted')).toEqual([contacted.id]);

    const res = await people.sales.call('get', '/leads?owner=me&limit=100').expect(200);
    const row = res.body.data.items.find((i) => i.opportunityId === withEmail.id);
    expect(row.outreach).toEqual({ state: 'ready', label: 'Ready to reach out', ways: ['email'] });
  });

  test('Reach out reports how many of my businesses need a contact, matching the list', async () => {
    const res = await people.sales.call('get', '/session').expect(200);
    expect(res.body.data.needsContact).toBe((await listIds('needs_contact')).length);
    expect(res.body.data.needsContact).toBeGreaterThan(0);
  });
});

describe('Sent back from Reach out', () => {
  let sentBack;

  beforeAll(async () => {
    sentBack = await addBusiness();
    await people.sales.call('post', `/session/${sentBack.id}/needs-research`, { note: 'Wrong page' }).expect(200);
  });

  test('it waits under "Needs a contact" and the business page offers Back to Reach out', async () => {
    expect((await statusOf(sentBack)).state).toBe('sent_back');
    expect(await listIds('needs_contact')).toContain(sentBack.id);
    const page = await people.sales.call('get', `/leads/${sentBack.id}`).expect(200);
    expect(page.body.data.recommendation.key).toBe('sent_back');
    expect(page.body.data.recommendation.action.type).toBe('back_to_outreach');
  });

  test('it can only go back once there is a way to reach it', async () => {
    const res = await people.sales.call('post', `/session/${sentBack.id}/back-to-outreach`).expect(409);
    expect(res.body.message || res.body.error?.message || '').toMatch(/way to reach/);
  });

  test('only people who reach out can put it back, and only in their own agency', async () => {
    await addWay(sentBack);
    await people.qualifier.call('post', `/session/${sentBack.id}/back-to-outreach`).expect(403);
    await people.outsider.call('post', `/session/${sentBack.id}/back-to-outreach`).expect(404);
    expect((await Opportunity.findByPk(sentBack.id)).qualificationStatus).toBe('needs_research');
  });

  test('with a contact it goes back to the queue as it was before', async () => {
    const before = (await people.sales.call('get', '/session').expect(200)).body.data.ready;
    const res = await people.sales.call('post', `/session/${sentBack.id}/back-to-outreach`).expect(200);
    expect(res.body.data.outreach.state).toBe('ready');
    const opp = await Opportunity.findByPk(sentBack.id);
    expect(opp.qualificationStatus).toBeNull();
    expect(opp.assignedToUserId).toBe(people.sales.user.id);
    expect((await people.sales.call('get', '/session').expect(200)).body.data.ready).toBe(before + 1);
  });

  test('a business that was not sent back cannot be "put back"', async () => {
    const fresh = await addBusiness();
    await addWay(fresh);
    await people.sales.call('post', `/session/${fresh.id}/back-to-outreach`).expect(409);
  });
});
