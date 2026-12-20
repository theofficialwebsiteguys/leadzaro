'use strict';

const crypto = require('node:crypto');
const request = require('supertest');
const app = require('../app');
const {
  sequelize, Organization, Opportunity, Contact, ProjectKickoff, ProjectKickoffAsset, PaymentLinkRequest, SalesPayment, Notification, ServicePlan,
} = require('../models');
const { env } = require('../core/config/env');
const { createOrganization, createRoleAssignedMember, loginAs } = require('./helpers/factory');
const { getStripeAdapter } = require('../core/integrations/stripe/stripeAdapter');
const { getStorageProvider } = require('../core/storage/storageProvider');
const { getEmailAdapter } = require('../core/notifications/emailAdapter');
const { processWebhook } = require('../modules/billing/webhookService');
const kickoffService = require('../modules/kickoff/kickoffService');
const { hashToken } = require('../core/security/tokens');
const { SYSTEM_USER_ID } = require('../core/constants/systemUser');

const API = '/api/v1/public/kickoffs';
const SITE_ORIGIN = 'http://localhost:4300';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(64)]);

afterAll(async () => {
  await sequelize.close();
});

function uniqueEmail(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}@example.test`;
}

function intake(overrides = {}) {
  return {
    business: { name: 'Kickoff Test Bakery', description: 'Custom cakes and cookies for events.', serviceArea: { mode: 'local', text: 'Nyack, NY' } },
    contact: { name: 'Pat Example', email: uniqueEmail('kickoff'), phone: '845-555-0100' },
    goal: { primary: 'help_decide' },
    domain: { status: 'unsure' },
    pages: { mode: 'recommend' },
    features: { mode: 'choose', selected: ['online_booking', 'photo_gallery'] },
    materials: {
      logo: { status: 'have' }, photos: { status: 'later' }, content: { status: 'help' }, colors: { status: 'none' },
    },
    communication: { preferred: 'text' },
    ...overrides,
  };
}

async function start(answers = intake(), extra = {}) {
  const res = await request(app).post(API).send({ submissionKey: crypto.randomUUID(), answers, ...extra });
  return res;
}

async function started(answers) {
  const res = await start(answers);
  expect(res.status).toBe(200);
  return { token: res.body.data.token, kickoff: res.body.data.kickoff };
}

function asClient(token) {
  return {
    get: (path = '') => request(app).get(`${API}/current${path}`).set('X-Kickoff-Token', token),
    put: (body) => request(app).put(`${API}/current`).set('X-Kickoff-Token', token).send(body),
    patch: (body) => request(app).patch(`${API}/current/details`).set('X-Kickoff-Token', token).send(body),
    upload: (buffer, filename, kind, contentType) => request(app).post(`${API}/current/assets`).set('X-Kickoff-Token', token)
      .field('kind', kind).attach('file', buffer, { filename, contentType }),
    remove: (assetId) => request(app).delete(`${API}/current/assets/${assetId}`).set('X-Kickoff-Token', token),
    checkout: () => request(app).post(`${API}/current/checkout`).set('X-Kickoff-Token', token).send({}),
    simulate: (outcome) => request(app).post(`${API}/current/checkout/simulate`).set('X-Kickoff-Token', token).send({ outcome }),
  };
}

async function paidEventFor(kickoffId, overrides = {}) {
  const kickoff = await ProjectKickoff.findByPk(kickoffId);
  const req = await PaymentLinkRequest.findByPk(kickoff.paymentLinkRequestId);
  return getStripeAdapter().buildCheckoutCompletedEvent({
    opportunityId: req.opportunityId,
    agencyOrganizationId: req.agencyOrganizationId,
    paymentRequestId: req.id,
    stripeCustomerId: req.stripeCustomerId,
    stripeCheckoutSessionId: req.stripeCheckoutSessionId,
    amountTotal: req.initialAmountCents,
    currency: req.currency,
    mode: 'subscription',
    ...overrides,
  });
}

async function defaultAgency() {
  return Organization.findOne({ where: { type: 'agency', status: 'active' }, order: [['createdAt', 'ASC']] });
}

async function adminOfDefaultAgency() {
  const agency = await defaultAgency();
  const { user, password } = await createRoleAssignedMember(sequelize.models, { organizationId: agency.id, roleKeys: ['administrator'] });
  const login = await loginAs(app, user.email, password);
  return { agency, user, auth: (r) => r.set('Authorization', `Bearer ${login.token}`).set('X-Organization-Id', agency.id) };
}

describe('Kickoff: configuration and CORS', () => {
  test('the page learns availability and the server-side price; only allowed origins may call it', async () => {
    const res = await request(app).get(`${API}/config`).set('Origin', SITE_ORIGIN);
    expect(res.status).toBe(200);
    const plan = await ServicePlan.findOne({ where: { key: 'starter_website' } });
    expect(res.body.data.available).toBe(true);
    expect(res.body.data.mode).toBe('mock');
    expect(res.body.data.plan).toEqual({ name: plan.name, amountCents: plan.amountCents, currency: 'usd', interval: 'month' });
    expect(res.headers['access-control-allow-origin']).toBe(SITE_ORIGIN);
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();

    const preflight = await request(app).options(`${API}/current`).set('Origin', SITE_ORIGIN)
      .set('Access-Control-Request-Method', 'PUT').set('Access-Control-Request-Headers', 'content-type,x-kickoff-token');
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-headers']).toMatch(/X-Kickoff-Token/i);

    const foreign = await request(app).get(`${API}/config`).set('Origin', 'https://evil.example');
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('Kickoff: intake', () => {
  test('requires only the essentials and says which ones are missing', async () => {
    const res = await start({ business: { name: '' }, contact: {} });
    expect(res.status).toBe(422);
    expect(Object.keys(res.body.fields).sort()).toEqual([
      'business.description', 'business.name', 'business.serviceArea.mode', 'contact.email', 'contact.name', 'contact.phone', 'goal.primary',
    ]);
  });

  test('"I’m not sure", "send later" and "help me" answers satisfy their questions and stay distinct', async () => {
    const { token, kickoff } = await started(intake());
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(kickoff.paymentStatus).toBe('not_started');
    expect(kickoff.workStatus).toBe('intake');
    const byKind = (kind) => kickoff.outstanding.filter((i) => i.kind === kind).map((i) => i.key).sort();
    expect(byKind('help')).toEqual(['content', 'domain', 'goal', 'pages']);
    expect(byKind('later')).toEqual(['photos']);
    // Said they have a logo but haven't uploaded it yet.
    expect(byKind('upload')).toEqual(['logo']);
    // "No brand colors" is a plain answer — not something we promise to make.
    expect(kickoff.outstanding.map((i) => i.key)).not.toContain('colors');
    expect(kickoff.requestedExtras).toEqual(['Online booking', 'Photo gallery']);
    expect(kickoff.answers.materials.colors.status).toBe('none');

    const stored = await ProjectKickoff.findByPk(kickoff.id);
    const opportunity = await Opportunity.findByPk(stored.opportunityId);
    const organization = await Organization.findByPk(stored.organizationId);
    expect(organization.type).toBe('prospect');
    expect(organization.name).toBe('Kickoff Test Bakery');
    expect(opportunity.stage).toBe('new');
    expect(opportunity.assignedToUserId).toBeNull();
    const contact = await Contact.findOne({ where: { organizationId: organization.id } });
    expect(contact.email).toBe(kickoff.answers.contact.email);
    expect(contact.source).toBe('kickoff_form');
  });

  test('online-only businesses need no location; a local one does', async () => {
    const online = await start(intake({ business: { name: 'Web Shop', description: 'Prints', serviceArea: { mode: 'online' } } }));
    expect(online.status).toBe(200);
    const local = await start(intake({ business: { name: 'Shop', description: 'Prints', serviceArea: { mode: 'local' } } }));
    expect(local.status).toBe(422);
    expect(local.body.fields['business.serviceArea.text']).toBeDefined();
  });

  test('refuses passwords pasted into free text', async () => {
    const res = await start(intake({ notes: 'Our GoDaddy login is password: hunter22' }));
    expect(res.status).toBe(422);
    expect(res.body.fields.notes).toMatch(/passwords/i);
  });

  test('long numeric ids in links and emails aren’t mistaken for card numbers', async () => {
    // 4111111111111111 passes the card checksum; as part of a link or email it's just an id.
    const res = await start(intake({
      contact: { name: 'Pat Example', email: `pat4111111111111111_${Date.now()}@example.test`, phone: '845-555-0100' },
      social: { links: 'https://www.facebook.com/profile.php?id=4111111111111111' },
    }));
    expect(res.status).toBe(200);
    const inNotes = await start(intake({ notes: 'Card 4111 1111 1111 1111 for the domain' }));
    expect(inNotes.status).toBe(422);
  });

  test('a filled honeypot stores nothing and issues no token', async () => {
    const before = await ProjectKickoff.count();
    const res = await start(intake(), { fax: 'bot' });
    expect(res.status).toBe(200);
    expect(res.body.data.token).toBeUndefined();
    expect(await ProjectKickoff.count()).toBe(before);
  });

  test('retrying the same submission returns the same kickoff instead of a duplicate — only for the same email', async () => {
    const submissionKey = crypto.randomUUID();
    const answers = intake();
    const first = await request(app).post(API).send({ submissionKey, answers });
    const again = await request(app).post(API).send({ submissionKey, answers });
    expect(again.status).toBe(200);
    expect(again.body.data.kickoff.id).toBe(first.body.data.kickoff.id);
    // Stored hashed, never as given.
    expect(await ProjectKickoff.count({ where: { submissionKey } })).toBe(0);
    expect(await ProjectKickoff.count({ where: { submissionKey: hashToken(submissionKey) } })).toBe(1);

    const otherEmail = await request(app).post(API).send({ submissionKey, answers: intake() });
    expect(otherEmail.status).toBe(409);
    const shortKey = await request(app).post(API).send({ submissionKey: 'abcdefghijklmnop', answers: intake() });
    expect(shortKey.status).toBe(422);
  });

  test('details can be edited before payment', async () => {
    const { token } = await started();
    const res = await asClient(token).put({ answers: intake({ business: { name: 'Renamed Bakery', description: 'Cakes', serviceArea: { mode: 'online' } } }) });
    expect(res.status).toBe(200);
    expect(res.body.data.answers.business.name).toBe('Renamed Bakery');
    const kickoff = await ProjectKickoff.findByPk(res.body.data.id);
    expect((await Organization.findByPk(kickoff.organizationId)).name).toBe('Renamed Bakery');
  });
});

describe('Kickoff: access', () => {
  test('a missing, malformed or unknown token is refused', async () => {
    expect((await request(app).get(`${API}/current`)).status).toBe(401);
    expect((await asClient('not-a-token').get()).status).toBe(401);
    expect((await asClient(crypto.randomBytes(32).toString('hex')).get()).status).toBe(401);
  });

  test('a client can never read or change another client’s kickoff', async () => {
    const a = await started();
    const b = await started();
    const upload = await asClient(a.token).upload(PNG, 'logo.png', 'logo', 'image/png');
    expect(upload.status).toBe(200);

    const bView = await asClient(b.token).get();
    expect(bView.body.data.id).toBe(b.kickoff.id);
    expect(bView.body.data.assets).toHaveLength(0);
    // B can't remove A's file, even knowing its id.
    expect((await asClient(b.token).remove(upload.body.data.asset.id)).status).toBe(404);
    expect(await ProjectKickoffAsset.count({ where: { id: upload.body.data.asset.id, status: 'stored' } })).toBe(1);
  });

  test('an expired token stops working', async () => {
    const { token, kickoff } = await started();
    await sequelize.query('UPDATE "ProjectKickoffAccessTokens" SET "expiresAt" = NOW() - INTERVAL \'1 minute\' WHERE "kickoffId" = :id', { replacements: { id: kickoff.id } });
    const res = await asClient(token).get();
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('access_expired');
  });

  test('recovery emails a new link without revealing whether the email matched', async () => {
    const { kickoff } = await started();
    const sent = [];
    const spy = jest.spyOn(getEmailAdapter(), 'send').mockImplementation(async (msg) => { sent.push(msg); return { delivered: false, provider: 'console' }; });
    try {
      const unknown = await request(app).post(`${API}/recover`).send({ email: uniqueEmail('nobody') });
      const known = await request(app).post(`${API}/recover`).send({ email: kickoff.answers.contact.email.toUpperCase() });
      expect(unknown.status).toBe(200);
      expect(known.status).toBe(200);
      expect(unknown.body).toEqual(known.body);
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toBe(kickoff.answers.contact.email);
      const token = sent[0].text.match(/access=([a-f0-9]{64})/)[1];
      expect((await asClient(token).get()).body.data.id).toBe(kickoff.id);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('Kickoff: uploads', () => {
  test('stores accepted files, lists them by name, and removes them', async () => {
    const { token } = await started();
    const res = await asClient(token).upload(PNG, 'Our Logo.png', 'logo', 'image/png');
    expect(res.status).toBe(200);
    expect(res.body.data.asset).toMatchObject({ originalName: 'Our Logo.png', mimeType: 'image/png', kind: 'logo' });
    const view = await asClient(token).get();
    expect(view.body.data.assets.map((a) => a.originalName)).toEqual(['Our Logo.png']);
    expect(view.body.data.outstanding.map((i) => i.key)).not.toContain('logo');

    expect((await asClient(token).remove(res.body.data.asset.id)).status).toBe(200);
    expect((await asClient(token).get()).body.data.assets).toHaveLength(0);
  });

  test('rejects unsupported types and files whose contents don’t match their name', async () => {
    const { token } = await started();
    const exe = await asClient(token).upload(Buffer.from('MZ....'), 'setup.exe', 'other', 'application/octet-stream');
    expect(exe.status).toBe(415);
    const fake = await asClient(token).upload(Buffer.from('<html>not a png</html>'), 'photo.png', 'photo', 'image/png');
    expect(fake.status).toBe(415);
    expect(fake.body.code).toBe('type_mismatch');
    expect(await ProjectKickoffAsset.count({ where: { kickoffId: (await asClient(token).get()).body.data.id } })).toBe(0);
  });

  test('rejects files over 20 MB', async () => {
    const { token } = await started();
    const big = Buffer.concat([PNG, Buffer.alloc(21 * 1024 * 1024)]);
    const res = await asClient(token).upload(big, 'huge.png', 'photo', 'image/png');
    expect(res.status).toBe(413);
  });

  test('a failed upload records nothing, and the retry succeeds', async () => {
    const { token, kickoff } = await started();
    const spy = jest.spyOn(getStorageProvider(), 'upload').mockRejectedValueOnce(new Error('storage is down'));
    try {
      const failed = await asClient(token).upload(PNG, 'menu.png', 'content', 'image/png');
      expect(failed.status).toBe(500);
      expect(await ProjectKickoffAsset.count({ where: { kickoffId: kickoff.id } })).toBe(0);
      const retry = await asClient(token).upload(PNG, 'menu.png', 'content', 'image/png');
      expect(retry.status).toBe(200);
      expect(await ProjectKickoffAsset.count({ where: { kickoffId: kickoff.id, status: 'stored' } })).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('Kickoff: checkout and payment', () => {
  test('repeated clicks get one checkout session; cancelling and coming back resumes it', async () => {
    const { token, kickoff } = await started();
    const clicks = await Promise.all([asClient(token).checkout(), asClient(token).checkout(), asClient(token).checkout()]);
    clicks.forEach((res) => expect(res.status).toBe(200));
    // A click that lands while another is still setting up is told to wait, never given a second session.
    clicks.forEach((res) => expect(['redirect', 'busy']).toContain(res.body.data.status));
    const urls = new Set(clicks.map((res) => res.body.data.url).filter(Boolean));
    expect(urls.size).toBe(1);
    const requests = await PaymentLinkRequest.findAll({ where: { opportunityId: (await ProjectKickoff.findByPk(kickoff.id)).opportunityId } });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ kind: 'checkout_session', status: 'created', recurringInterval: 'month' });
    // The amount is the service plan's, whatever the browser sends.
    const plan = await ServicePlan.findOne({ where: { key: 'starter_website' } });
    expect(requests[0].initialAmountCents).toBe(plan.amountCents);

    // Back from Stripe's cancel page: still unpaid, intake intact, same session offered again.
    const view = await asClient(token).get();
    expect(view.body.data.paymentStatus).toBe('checkout_open');
    expect(view.body.data.answers.business.name).toBe('Kickoff Test Bakery');
    const resume = await asClient(token).checkout();
    expect(resume.body.data.url).toBe([...urls][0]);
  });

  test('an expired session is replaced by a new one and the old one is closed', async () => {
    const { token, kickoff } = await started();
    const first = await asClient(token).checkout();
    const stored = await ProjectKickoff.findByPk(kickoff.id);
    await PaymentLinkRequest.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: stored.paymentLinkRequestId } });
    const second = await asClient(token).checkout();
    expect(second.body.data.url).not.toBe(first.body.data.url);
    const old = await PaymentLinkRequest.findByPk(stored.paymentLinkRequestId);
    expect(old.status).toBe('replaced');
  });

  test('a near-expiry session that was just paid in another tab is never replaced by a second one', async () => {
    const { token, kickoff } = await started();
    const first = await asClient(token).checkout();
    const stored = await ProjectKickoff.findByPk(kickoff.id);
    const req = await PaymentLinkRequest.findByPk(stored.paymentLinkRequestId);
    // Under two minutes left, and the client has just completed it elsewhere.
    await req.update({ expiresAt: new Date(Date.now() + 60 * 1000) });
    Object.assign(getStripeAdapter().sessions.get(req.stripeCheckoutSessionId), { status: 'complete', payment_status: 'unpaid' });

    const again = await asClient(token).checkout();
    expect(again.status).toBe(200);
    expect(again.body.data.status).toBe('processing');
    expect(again.body.data.url).toBeUndefined();
    const open = await PaymentLinkRequest.count({ where: { opportunityId: stored.opportunityId, status: ['creating', 'created', 'sent'] } });
    expect(open).toBe(0);
    expect((await ProjectKickoff.findByPk(kickoff.id)).paymentLinkRequestId).toBe(req.id);
    expect(first.body.data.url).toBeTruthy();
  });

  test('never opens a kickoff checkout while another payment link is open for the same deal', async () => {
    const { token, kickoff } = await started();
    const { opportunityId, organizationId, agencyOrganizationId } = await ProjectKickoff.findByPk(kickoff.id);
    await PaymentLinkRequest.create({
      opportunityId, organizationId, agencyOrganizationId, kind: 'payment_link', status: 'sent', createdByUserId: SYSTEM_USER_ID, stripePaymentLinkUrl: 'https://mock.stripe.test/pay/x',
    });
    const res = await asClient(token).checkout();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('other_payment_open');
    expect(await PaymentLinkRequest.count({ where: { opportunityId, kind: 'checkout_session' } })).toBe(0);
  });

  test('delayed confirmation shows as processing, never as a failure, and blocks a second checkout', async () => {
    const { token, kickoff } = await started();
    await asClient(token).checkout();
    expect((await asClient(token).simulate('processing')).status).toBe(200);
    const view = await asClient(token).get();
    expect(view.body.data.paymentStatus).toBe('processing');
    const again = await asClient(token).checkout();
    expect(again.body.data.status).toBe('processing');
    expect(again.body.data.url).toBeUndefined();
    const opportunityId = (await ProjectKickoff.findByPk(kickoff.id)).opportunityId;
    expect(await PaymentLinkRequest.count({ where: { opportunityId } })).toBe(1);
  });

  test('a paid webhook completes the kickoff without the client returning, exactly once', async () => {
    const { user } = await adminOfDefaultAgency();
    const { token, kickoff } = await started();
    await asClient(token).upload(PNG, 'logo.png', 'logo', 'image/png');
    await asClient(token).checkout();
    const sent = [];
    const spy = jest.spyOn(getEmailAdapter(), 'send').mockImplementation(async (msg) => { sent.push(msg); return { delivered: true, provider: 'smtp' }; });
    try {
      const event = await paidEventFor(kickoff.id);
      const first = await processWebhook(Buffer.from(JSON.stringify(event)), null);
      const duplicate = await processWebhook(Buffer.from(JSON.stringify(event)), null);
      // Same checkout reported again under a different event id (e.g. async_payment_succeeded).
      const sameSession = await processWebhook(Buffer.from(JSON.stringify({ ...event, id: `mock_evt_${crypto.randomUUID()}` })), null);
      expect(first.status).toBe('processed');
      expect(duplicate).toEqual({ duplicate: true });
      expect(sameSession.duplicate).toBe(false);

      const stored = await ProjectKickoff.findByPk(kickoff.id);
      expect(stored.paymentStatus).toBe('paid');
      expect(stored.workStatus).toBe('ready_for_review');
      expect(stored.clientConfirmationSentAt).not.toBeNull();
      expect(await SalesPayment.count({ where: { opportunityId: stored.opportunityId } })).toBe(1);

      const notices = (await Notification.findAll({ where: { type: 'kickoff.paid' } })).filter((n) => n.data?.kickoffId === kickoff.id);
      expect(notices.map((n) => n.userId)).toContain(user.id);
      expect(new Set(notices.map((n) => n.userId)).size).toBe(notices.length);
      const toClient = sent.filter((m) => m.to === kickoff.answers.contact.email);
      expect(toClient).toHaveLength(1);
      expect(toClient[0].text).toContain('logo.png');
      expect(toClient[0].text).toMatch(/get-started\/confirmation\/\?access=[a-f0-9]{64}/);

      // Unassigned self-serve sale goes to the approvals queue.
      const opportunity = await Opportunity.findByPk(stored.opportunityId);
      expect(opportunity.closingStatus).toBe('submitted');
      expect(opportunity.paymentConfirmedAt).not.toBeNull();

      // The client sees it next time they look, and can't start another checkout.
      const view = await asClient(token).get();
      expect(view.body.data.paymentStatus).toBe('paid');
      expect((await asClient(token).checkout()).body.data.status).toBe('paid');
      expect(await PaymentLinkRequest.count({ where: { opportunityId: stored.opportunityId } })).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('after paying, the essentials are locked but materials and notes can still be added', async () => {
    const { token } = await started();
    await asClient(token).checkout();
    await asClient(token).simulate('paid');
    const locked = await asClient(token).put({ answers: intake() });
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('locked');
    const more = await asClient(token).patch({ answers: { materials: { photos: { status: 'have' } }, notes: 'Photos are on our Facebook page.', business: { name: 'Ignored' } } });
    expect(more.status).toBe(200);
    expect(more.body.data.answers.materials.photos.status).toBe('have');
    expect(more.body.data.answers.notes).toBe('Photos are on our Facebook page.');
    expect(more.body.data.answers.business.name).toBe('Kickoff Test Bakery');
    expect((await asClient(token).upload(PNG, 'storefront.png', 'photo', 'image/png')).status).toBe(200);
  });
});

describe('Kickoff: the team’s side', () => {
  test('without a kickoff page on the website, the app says so up front and points to payment links', async () => {
    const { agency, auth } = await adminOfDefaultAgency();
    const org = await createOrganization(sequelize.models, { type: 'prospect', name: 'No Page Plumbing', managingAgencyOrganizationId: agency.id });
    const opportunity = await Opportunity.create({ organizationId: org.id, agencyOrganizationId: agency.id, stage: 'proposal' });
    const workspace = () => auth(request(app).get(`/api/v1/sales/leads/${opportunity.id}`));
    expect((await workspace()).body.data.nextStepsAvailable).toBe(true);
    const site = env.KICKOFF_SITE_URL;
    env.KICKOFF_SITE_URL = '';
    try {
      expect((await workspace()).body.data.nextStepsAvailable).toBe(false);
      const refused = await auth(request(app).post(`/api/v1/sales/leads/${opportunity.id}/kickoff-invitation`));
      expect(refused.status).toBe(503);
      expect(refused.body.message).toMatch(/payment link/i);
    } finally {
      env.KICKOFF_SITE_URL = site;
    }
  });

  test('a personalized invitation pre-fills the lead and marks the conversation done; it works once', async () => {
    const { agency, auth } = await adminOfDefaultAgency();
    const org = await createOrganization(sequelize.models, { type: 'prospect', name: 'Invited Plumbing', managingAgencyOrganizationId: agency.id });
    const opportunity = await Opportunity.create({ organizationId: org.id, agencyOrganizationId: agency.id, stage: 'proposal' });
    await Contact.create({
      organizationId: org.id, agencyOrganizationId: agency.id, name: 'Robin Invite', email: uniqueEmail('invite'), phone: '845-555-0111', isPrimary: true,
    });

    const created = await auth(request(app).post(`/api/v1/sales/leads/${opportunity.id}/kickoff-invitation`));
    expect(created.status).toBe(200);
    const invite = new URL(created.body.data.url).searchParams.get('invite');
    expect(invite).toMatch(/^[a-f0-9]{64}$/);
    expect(created.body.data.url).not.toContain('Robin');

    const preview = await request(app).get(`${API}/invitations/${invite}`);
    expect(preview.status).toBe(200);
    expect(preview.body.data).toMatchObject({ conversationCompleted: true, prefill: { businessName: 'Invited Plumbing', contactName: 'Robin Invite' } });

    const orgsBefore = await Organization.count();
    const res = await start(intake({ business: { name: 'Invited Plumbing', description: 'Plumbing repairs', serviceArea: { mode: 'local', text: 'Rockland County' } } }), { inviteToken: invite });
    expect(res.status).toBe(200);
    expect(res.body.data.kickoff.conversationCompleted).toBe(true);
    expect(await Organization.count()).toBe(orgsBefore);
    expect((await ProjectKickoff.findByPk(res.body.data.kickoff.id)).opportunityId).toBe(opportunity.id);

    const reuse = await start(intake(), { inviteToken: invite });
    expect(reuse.status).toBe(409);
    expect((await request(app).get(`${API}/invitations/${invite}`)).status).toBe(409);
  });

  test('the team sees the intake, files and statuses; another agency cannot', async () => {
    const { auth } = await adminOfDefaultAgency();
    const { token, kickoff } = await started();
    await asClient(token).upload(PNG, 'logo.png', 'logo', 'image/png');
    const { opportunityId } = await ProjectKickoff.findByPk(kickoff.id);

    const view = await auth(request(app).get(`/api/v1/sales/leads/${opportunityId}/kickoff`));
    expect(view.status).toBe(200);
    expect(view.body.data.kickoff).toMatchObject({ paymentStatus: 'not_started', workStatus: 'intake' });
    expect(view.body.data.kickoff.assets[0]).toMatchObject({ originalName: 'logo.png' });
    expect(view.body.data.kickoff.assets[0].url).toBeTruthy();

    // Work status only moves once paid, and never changes payment status.
    expect((await auth(request(app).put(`/api/v1/sales/leads/${opportunityId}/kickoff/work-status`).send({ workStatus: 'in_review' }))).status).toBe(409);
    await asClient(token).checkout();
    await asClient(token).simulate('paid');
    const moved = await auth(request(app).put(`/api/v1/sales/leads/${opportunityId}/kickoff/work-status`).send({ workStatus: 'in_review' }));
    expect(moved.status).toBe(200);
    expect(moved.body.data.kickoff).toMatchObject({ workStatus: 'in_review', paymentStatus: 'paid' });

    const other = await createOrganization(sequelize.models, { type: 'agency' });
    const { user, password } = await createRoleAssignedMember(sequelize.models, { organizationId: other.id, roleKeys: ['administrator'] });
    const login = await loginAs(app, user.email, password);
    const foreign = await request(app).get(`/api/v1/sales/leads/${opportunityId}/kickoff`).set('Authorization', `Bearer ${login.token}`).set('X-Organization-Id', other.id);
    expect(foreign.status).toBe(404);
  });

  test('the kickoff fills blanks in the sale → client handoff', async () => {
    const { token, kickoff } = await started(intake({ social: { links: 'https://facebook.com/kickoffbakery https://instagram.com/kickoffbakery' } }));
    await asClient(token).upload(PNG, 'logo.png', 'logo', 'image/png');
    const { opportunityId } = await ProjectKickoff.findByPk(kickoff.id);
    const details = await kickoffService.handoffDetails(opportunityId);
    expect(details.checklist).toEqual({ logo: true, photos: false, content: false });
    expect(details.socialLinks.facebook).toBe('https://facebook.com/kickoffbakery');
    expect(details.socialLinks.instagram).toBe('https://instagram.com/kickoffbakery');
    expect(details.missingInfo).toMatch(/Business photos/);
    expect(details.requirements).toMatch(/Requested features .*Online booking/);
  });
});
