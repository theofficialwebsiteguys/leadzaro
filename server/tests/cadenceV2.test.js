'use strict';

/**
 * Leadzaro V2 follow-up sequence and cold-email pacing:
 * - every touch schedules the next step, and the sequence parks the deal after four;
 * - a reply restarts it gently; "not interested" stops it;
 * - follow-up drafts pick the step and channel (AI is off in tests: templates);
 * - the 24-hour cold-email limit is enforced on the server, replies excepted.
 * No email leaves the test run: sending is stubbed and the console adapter is forced.
 */
process.env.COLD_EMAIL_DAILY_LIMIT = '2';

const request = require('supertest');
const app = require('../app');
const { sequelize, Opportunity, Organization, ContactPoint, OutreachActivity } = require('../models');
const { flushBackgroundWork } = require('../core/jobs/background');
const channels = require('../modules/sales/channelService');
const { createOrganization, createRoleAssignedMember, loginAs } = require('./helpers/factory');

afterAll(async () => {
  jest.restoreAllMocks();
  await flushBackgroundWork();
  await sequelize.close();
});

let agency;
const people = {};
const DAY = 86400000;
let n = 0;

async function member(name, roleKeys) {
  const { user, password } = await createRoleAssignedMember(sequelize.models, { organizationId: agency.id, roleKeys });
  const login = await loginAs(app, user.email, password);
  const call = (method, url, body) => {
    const req = request(app)[method](`/api/v1/sales${url}`).set('Authorization', `Bearer ${login.token}`).set('X-Organization-Id', agency.id);
    return body ? req.send(body) : req;
  };
  people[name] = { user, call };
}

/** A lead with a confirmed Facebook page and, optionally, an email address. */
async function newLead({ email = null } = {}) {
  n += 1;
  const res = await people.sales.call('post', '/leads', { leadData: { name: `Cadence Cafe ${n}`, city: 'Nyack', state: 'NY' }, confirmNew: true });
  expect(res.status).toBe(200);
  const id = res.body.data.opportunityId;
  const opp = await Opportunity.findByPk(id);
  if (email) await Organization.update({ email }, { where: { id: opp.organizationId } });
  await ContactPoint.create({
    agencyOrganizationId: agency.id, organizationId: opp.organizationId, kind: 'facebook', value: `facebook.com/cadencecafe${n}`, url: `https://facebook.com/cadencecafe${n}`, confidence: 'confirmed',
  });
  return id;
}

const touch = (id, channel = 'facebook') => people.sales.call('post', `/leads/${id}/outcomes`, { channel, outcome: 'sent', idempotencyKey: `t-${id}-${Math.random()}` });
const inDays = (date) => Math.round((new Date(date).getTime() - Date.now()) / DAY);

beforeAll(async () => {
  agency = await createOrganization(sequelize.models, { type: 'agency' });
  await member('sales', ['sales_representative']);
  await member('qualifier', ['lead_qualifier']);
});

describe('Follow-up sequence', () => {
  test('each touch schedules the next step, and four touches park the deal for 90 days', async () => {
    const id = await newLead();
    await touch(id).expect(200);
    let opp = await Opportunity.findByPk(id);
    expect(opp.nextActionType).toBe('follow_up');
    expect(inDays(opp.nextActionAt)).toBe(4);
    expect(opp.nextActionNote).toMatch(/Follow-up 1 of 3/);

    await touch(id).expect(200);
    opp = await Opportunity.findByPk(id);
    expect(inDays(opp.nextActionAt)).toBe(4);
    expect(opp.nextActionNote).toMatch(/another way/);

    await touch(id).expect(200);
    opp = await Opportunity.findByPk(id);
    expect(inDays(opp.nextActionAt)).toBe(7);
    expect(opp.nextActionNote).toMatch(/Last follow-up/);

    await touch(id).expect(200);
    opp = await Opportunity.findByPk(id);
    expect(opp.stage).toBe('nurture');
    expect(inDays(opp.nextActionAt)).toBe(90);
    expect(opp.nextActionNote).toMatch(/No reply after 4 messages/);
  });

  test('a date the person picks wins over the sequence', async () => {
    const id = await newLead();
    const at = new Date(Date.now() + 10 * DAY).toISOString();
    await people.sales.call('post', `/leads/${id}/outcomes`, {
      channel: 'facebook', outcome: 'sent', nextAction: { at, type: 'follow_up' }, idempotencyKey: `pick-${id}`,
    }).expect(200);
    const opp = await Opportunity.findByPk(id);
    expect(inDays(opp.nextActionAt)).toBe(10);
  });

  test('after their reply, the next touch is a gentle check-in; "not interested" stops the sequence', async () => {
    const id = await newLead();
    await touch(id).expect(200);
    await people.sales.call('post', `/leads/${id}/outcomes`, { channel: 'facebook', outcome: 'replied', note: 'Maybe later', idempotencyKey: `r-${id}` }).expect(200);
    await touch(id).expect(200);
    let opp = await Opportunity.findByPk(id);
    expect(opp.nextActionNote).toMatch(/Check in/);
    expect(inDays(opp.nextActionAt)).toBe(4);

    await people.sales.call('post', `/leads/${id}/outcomes`, { channel: 'facebook', outcome: 'not_interested', idempotencyKey: `ni-${id}` }).expect(200);
    opp = await Opportunity.findByPk(id);
    expect(opp.stage).toBe('lost');
    expect(opp.nextActionAt).toBeNull();
  });
});

describe('Follow-up sequence after a reply', () => {
  test('a later date they asked for ("get back to me in March") survives your answer', async () => {
    const id = await newLead();
    await touch(id).expect(200);
    await people.sales.call('post', `/leads/${id}/outcomes`, { channel: 'facebook', outcome: 'replied', note: 'Try us in March', idempotencyKey: `rl-${id}` }).expect(200);
    // What the Gmail sync does for a "later" reply.
    await Opportunity.update({ nextActionAt: new Date(Date.now() + 60 * DAY), nextActionNote: 'They asked to hear back around then' }, { where: { id } });
    await touch(id).expect(200);
    const opp = await Opportunity.findByPk(id);
    expect(inDays(opp.nextActionAt)).toBe(60);
    expect(opp.nextActionNote).toMatch(/hear back/);
  });
});

describe('Follow-up drafts', () => {
  test('pick the step and channel, and switch channels on the second follow-up', async () => {
    const id = await newLead({ email: 'owner@cadence-cafe.example' });
    await touch(id, 'facebook').expect(200);
    let res = await people.sales.call('post', `/leads/${id}/draft-follow-up`, {}).expect(200);
    let d = res.body.data;
    expect(d.step).toBe('nudge');
    expect(d.suggestedChannel).toBe('facebook');
    expect(d.origin).toBe('template');
    expect(d.channels.facebook).toMatch(/Cadence Cafe/);
    expect(d.available).toEqual(['email', 'facebook']);

    await touch(id, 'facebook').expect(200);
    res = await people.sales.call('post', `/leads/${id}/draft-follow-up`, {}).expect(200);
    d = res.body.data;
    expect(d.step).toBe('switch');
    expect(d.suggestedChannel).toBe('email');
    expect(d.lastTouch.channel).toBe('facebook');
  });

  test('need outreach permission and refuse a do-not-contact business', async () => {
    const id = await newLead();
    await people.qualifier.call('post', `/leads/${id}/draft-follow-up`, {}).expect(403);
    await Opportunity.update({ doNotContact: true }, { where: { id } });
    await people.sales.call('post', `/leads/${id}/draft-follow-up`, {}).expect(409);
  });
});

describe('Cold-email pacing', () => {
  beforeAll(() => {
    // Pretend a mailbox is connected and accepts the message: nothing is delivered.
    jest.spyOn(channels, 'emailReady').mockResolvedValue({ ok: true });
    jest.spyOn(channels, 'sendEmail').mockImplementation(async () => ({ ok: true, status: 'sent', providerMessageId: `m-${Math.random()}`, providerThreadId: 'thread-1', provider: 'gmail' }));
  });

  const send = (id, extra = {}) => people.sales.call('post', `/leads/${id}/send`, {
    channel: 'email', subject: `Idea for ${id}`, body: `Hello there, a quick idea for business ${id}.`, idempotencyKey: require('crypto').randomUUID(), ...extra,
  });

  test('sending without a date starts the sequence; the 24-hour limit stops the third cold email', async () => {
    const a = await newLead({ email: 'a@pace.example' });
    const b = await newLead({ email: 'b@pace.example' });
    const c = await newLead({ email: 'c@pace.example' });
    await send(a).expect(200);
    const opp = await Opportunity.findByPk(a);
    expect(inDays(opp.nextActionAt)).toBe(4);
    expect(opp.nextActionNote).toMatch(/Follow-up 1 of 3/);

    await send(b).expect(200);
    const blocked = await send(c);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error?.code || blocked.body.code).toBe('daily_limit');
    expect(await OutreachActivity.count({ where: { opportunityId: c } })).toBe(0);

    const status = await people.sales.call('get', '/session').expect(200);
    expect(status.body.data.emailsSent).toBe(2);
    expect(status.body.data.emailLimit).toBe(2);
  });

  test('a business that wrote back can still be answered over the limit', async () => {
    const d = await newLead({ email: 'd@pace.example' });
    await people.sales.call('post', `/leads/${d}/outcomes`, { channel: 'email', outcome: 'replied', note: 'Tell me more', idempotencyKey: `rep-${d}` }).expect(200);
    await send(d).expect(200);
  });
});
