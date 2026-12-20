'use strict';

/**
 * The reason a message is built around (ADR 0022):
 * - load speed is never a reason by itself: not offered, ranked, shown to the
 *   customer or sent to the AI until a person confirms it;
 * - the AI gets one reason, picked by the app or the salesperson;
 * - picking found / idea / own reasons, follow-ups, and who may do it.
 * AI is stubbed; nothing is sent and no paid API is called.
 */
const request = require('supertest');
const app = require('../app');
const { sequelize, Opportunity, Organization, ContactPoint, Finding } = require('../models');
const { flushBackgroundWork } = require('../core/jobs/background');
const ai = require('../core/integrations/ai/aiAdapter');
const { checkDraft } = require('../modules/sales/aiDraftService');
const { outreachPriority } = require('../core/crm/scoring');
const { createOrganization, createRoleAssignedMember, loginAs } = require('./helpers/factory');

const real = { configured: ai.configured, structured: ai.structured };
const people = {};
let agency;
let otherAgency;
let calls = [];
let n = 0;

afterAll(async () => {
  Object.assign(ai, real);
  await flushBackgroundWork();
  await sequelize.close();
});
afterEach(() => Object.assign(ai, real));

async function member(name, roleKeys, org = agency) {
  const { user, password } = await createRoleAssignedMember(sequelize.models, { organizationId: org.id, roleKeys });
  const login = await loginAs(app, user.email, password);
  people[name] = (method, url, body) => {
    const req = request(app)[method](`/api/v1/sales${url}`).set('Authorization', `Bearer ${login.token}`).set('X-Organization-Id', org.id);
    return body ? req.send(body) : req;
  };
}

async function newLead({ category = 'Restaurant', website = null, findings = [] } = {}) {
  n += 1;
  const res = await people.sales('post', '/leads', { leadData: { name: `Reason Grill ${n}`, city: 'Nyack', state: 'NY' }, confirmNew: true });
  expect(res.status).toBe(200);
  await flushBackgroundWork();
  const id = res.body.data.opportunityId;
  const { organizationId } = await Opportunity.findByPk(id);
  await Organization.update({ category, website, email: `owner${n}@reason-grill.example` }, { where: { id: organizationId } });
  await ContactPoint.create({
    agencyOrganizationId: agency.id, organizationId, kind: 'facebook', value: `facebook.com/reasongrill${n}`, url: `https://facebook.com/reasongrill${n}`, confidence: 'confirmed',
  });
  await Finding.destroy({ where: { organizationId } });
  const made = {};
  for (const f of findings) {
    made[f.category] = await Finding.create({
      agencyOrganizationId: agency.id, organizationId, source: 'check', confidence: 'likely', status: 'suggested', priority: 20, evidence: {}, ...f,
    });
  }
  return { id, organizationId, made };
}

const SLOW = { category: 'slow_mobile', observation: 'Their site scored 31/100 on Google’s mobile speed test.', priority: 40, evidence: { value: 31 } };
const NO_BOOKING = { category: 'no_online_booking', observation: 'We couldn’t find online booking on the pages we checked.', priority: 20 };

/** Turns AI on with a stub that records what it was given. */
function aiOn(body = 'Hi there,\n\nWould a couple of ideas be useful?') {
  calls = [];
  ai.configured = () => true;
  ai.structured = async (args) => {
    calls.push({ task: args.task, user: args.user, facts: JSON.parse(args.user.split('\n\n')[0]) });
    return {
      ok: true, model: 'test-model', costMicros: 0, data: { email: { subject: `Draft ${calls.length}`, body }, facebook: `Hi ${calls.length}`, instagram: '', contact_form: '', notes: '' },
    };
  };
}

const draft = (id, body = {}, who = 'sales') => people[who]('post', `/leads/${id}/draft-intro`, body);
const followUp = (id, body = {}) => people.sales('post', `/leads/${id}/draft-follow-up`, body);

beforeAll(async () => {
  agency = await createOrganization(sequelize.models, { type: 'agency' });
  otherAgency = await createOrganization(sequelize.models, { type: 'agency' });
  await member('sales', ['sales_representative']);
  await member('qualifier', ['lead_qualifier']);
  await member('outsider', ['administrator'], otherAgency);
});

describe('Load speed', () => {
  test('is not offered, ranked or sent to the AI until a person confirms it', async () => {
    const { id, made } = await newLead({ website: 'https://reason-grill.example', findings: [SLOW] });
    const key = `finding:${made.slow_mobile.id}`;
    const before = (await people.sales('get', `/leads/${id}/reasons`).expect(200)).body.data;
    expect(before.options.some((o) => o.key === key)).toBe(false);
    expect(before.options.length).toBeGreaterThan(2);
    expect(before.selected).toMatch(/^idea:/);
    await draft(id, { reason: { key } }).expect(409);

    aiOn();
    const res = await draft(id).expect(200);
    expect(res.body.data.origin).toBe('ai');
    expect(calls[0].user).not.toMatch(/31\/100|speed test/i);

    const listed = (await people.sales('get', `/leads/${id}/findings`).expect(200)).body.data;
    expect(listed.findings.find((f) => f.id === made.slow_mobile.id).background).toBe(true);

    await people.sales('post', `/leads/${id}/findings/${made.slow_mobile.id}/confirm`).expect(200);
    const after = (await people.sales('get', `/leads/${id}/reasons`).expect(200)).body.data;
    expect(after.options.some((o) => o.key === key)).toBe(true);
  });

  test('adds nothing to the ranking unless confirmed', () => {
    const points = [{ kind: 'email', value: 'a@b.example', confidence: 'likely', status: 'active' }];
    const f = { ...SLOW, label: 'Slow', confidence: 'confirmed', status: 'suggested' };
    const none = outreachPriority({ findings: [], contactPoints: points }).score;
    expect(outreachPriority({ findings: [f], contactPoints: points }).score).toBe(none);
    expect(outreachPriority({ findings: [{ ...f, status: 'confirmed' }], contactPoints: points }).score).toBeGreaterThan(none);
  });

  test('a message that still brings it up is flagged; ordinary wording is not', () => {
    const check = (body, opts = {}) => checkDraft({ email: { subject: 'Hi', body }, facebook: '', instagram: '', contact_form: '' }, { catalogue: [], ...opts }).warnings.join('\n');
    expect(check('Your website takes 8 seconds to load on a phone.')).toMatch(/how fast their website loads/);
    expect(check('A faster website could help.')).toMatch(/how fast their website loads/);
    expect(check('It can take a while to get a table on Fridays. Quick question: do you take bookings online?')).toBe('');
    expect(check('Your site is slow to load.', { speedOk: true })).toBe('');
  });
});

describe('One reason per message', () => {
  test('the app starts with the strongest find and the AI sees only that one', async () => {
    const { id, made } = await newLead({
      website: 'https://reason-grill.example',
      findings: [{ ...NO_BOOKING, priority: 25 }, { category: 'outdated_site', observation: 'The footer still says 2016.', evidence: { value: 2016 }, priority: 10 }],
    });
    aiOn();
    const d = (await draft(id).expect(200)).body.data;
    expect(d.reasons.selected).toBe(`finding:${made.no_online_booking.id}`);
    expect(d.usedFindingIds).toEqual([made.no_online_booking.id]);
    expect(calls[0].facts.mainReason).toMatchObject({ type: 'found', text: NO_BOOKING.observation });
    expect(calls[0].user).not.toMatch(/2016/);
  });

  test('picking another reason rewrites, sticks, and going back costs nothing', async () => {
    const { id, made } = await newLead({ website: 'https://reason-grill.example', findings: [NO_BOOKING] });
    const found = `finding:${made.no_online_booking.id}`;
    aiOn();
    const first = (await draft(id).expect(200)).body.data;
    const second = (await draft(id, { reason: { key: 'idea:events_catering' } }).expect(200)).body.data;
    expect(second.reasons.selected).toBe('idea:events_catering');
    expect(second.usedFindingIds).toEqual([]);
    expect(calls[1].facts.mainReason.type).toBe('idea');
    expect(calls[1].user).not.toMatch(/couldn’t find online booking/);
    expect((await draft(id).expect(200)).body.data.subject).toBe(second.subject);

    const back = (await draft(id, { reason: { key: found } }).expect(200)).body.data;
    expect(back.subject).toBe(first.subject);
    expect(calls).toHaveLength(2);
  });

  test('your own words are saved on the deal and become the reason', async () => {
    const { id } = await newLead({ website: 'https://reason-grill.example', findings: [NO_BOOKING] });
    const text = 'I eat there often and their menu is only a photo on Facebook';
    aiOn();
    const d = (await draft(id, { reason: { key: 'own', text } }).expect(200)).body.data;
    expect(d.reasons).toMatchObject({ selected: 'own', ownText: text });
    expect(calls[0].facts.mainReason).toEqual({ type: 'own', text });
    expect((await Opportunity.findByPk(id)).outreachReason).toBe(text);
  });

  test('with AI off, the standard draft opens with the picked reason', async () => {
    const { id, made } = await newLead({ website: 'https://reason-grill.example', findings: [NO_BOOKING] });
    const found = (await draft(id, { reason: { key: `finding:${made.no_online_booking.id}` } }).expect(200)).body.data;
    expect(found.origin).toBe('template');
    expect(found.body).toMatch(/couldn’t find a way to book online/);
    const idea = (await draft(id, { reason: { key: 'idea:hello' } }).expect(200)).body.data;
    expect(idea.body).toMatch(/wanted to introduce myself/);
    expect(idea.body).not.toMatch(/book online/);
  });

  test('a site that failed to load once is offered but never picked for you', async () => {
    const { id, made } = await newLead({ website: 'https://reason-grill.example', findings: [{ category: 'site_unreachable', observation: 'It didn’t load.', confidence: 'possible', priority: 40 }] });
    const r = (await people.sales('get', `/leads/${id}/reasons`).expect(200)).body.data;
    expect(r.options.find((o) => o.key === `finding:${made.site_unreachable.id}`)).toMatchObject({ unsure: true });
    expect(r.selected).toMatch(/^idea:/);
  });
});

describe('Bad input and access', () => {
  test('unknown, empty and oversized reasons are refused', async () => {
    const { id } = await newLead();
    await draft(id, { reason: { key: 'idea:nope' } }).expect(409);
    await draft(id, { reason: { key: 'own', text: '  ' } }).expect(422);
    await draft(id, { reason: { key: 'own', text: 'x'.repeat(1001) } }).expect(422);
    expect((await Opportunity.findByPk(id)).outreachReason).toBeFalsy();
  });

  test('a qualifier and another agency can’t change the reason', async () => {
    const { id } = await newLead();
    for (const who of ['qualifier', 'outsider']) {
      const res = await draft(id, { reason: { key: 'own', text: 'Mine now' } }, who);
      expect([403, 404]).toContain(res.status);
    }
    await people.outsider('get', `/leads/${id}/reasons`).expect(404);
    const opp = await Opportunity.findByPk(id);
    expect(opp.outreachReason).toBeFalsy();
    expect(opp.drafts?.reason).toBeUndefined();
  });
});

describe('Follow-ups', () => {
  const touch = (id) => people.sales('post', `/leads/${id}/outcomes`, { channel: 'facebook', outcome: 'sent', idempotencyKey: `r-${id}-${Math.random()}` }).expect(200);

  test('start on a reason not used yet, take your own, and the last one has none', async () => {
    const { id, made } = await newLead({ website: 'https://reason-grill.example', findings: [NO_BOOKING] });
    const found = `finding:${made.no_online_booking.id}`;
    aiOn();
    await draft(id).expect(200);
    await touch(id);

    const offered = (await people.sales('get', `/leads/${id}/reasons?for=follow-up`).expect(200)).body.data;
    expect(offered.selected).not.toBe(found);
    const d = (await followUp(id).expect(200)).body.data;
    expect(d.step).toBe('nudge');
    expect(d.reasons.selected).toBe(offered.selected);

    const own = (await followUp(id, { reason: { key: 'own', text: 'They just opened a patio' } }).expect(200)).body.data;
    expect(own.reasons).toMatchObject({ selected: 'own', ownText: 'They just opened a patio' });
    expect(calls[calls.length - 1].facts.mainReason).toEqual({ type: 'own', text: 'They just opened a patio' });
    // It belongs to this follow-up only; the reason on the deal stays as it was.
    expect((await Opportunity.findByPk(id)).outreachReason).toBeFalsy();

    await touch(id);
    await touch(id);
    const last = (await followUp(id).expect(200)).body.data;
    expect(last.step).toBe('final');
    expect(last.reasons).toMatchObject({ selected: null, options: [] });
    expect(calls[calls.length - 1].facts.mainReason).toBeNull();
  });
});
