'use strict';

const request = require('supertest');

// The engine reads websites over the network; here a site is whatever the test says it is.
const mockSites = new Map();
jest.mock('../modules/research/crawler', () => ({
  ...jest.requireActual('../modules/research/crawler'),
  crawlSite: jest.fn(async (url) => mockSites.get(new URL(url).hostname) || { status: 'failed', startUrl: url, finalUrl: url, siteDomain: null, pages: [], facts: [], error: 'not found' }),
}));

const app = require('../app');
const {
  sequelize, Organization, ContactPoint, OpenPlace, OpenPlaceArea, Opportunity, Lead,
} = require('../models');
const { createOrganization, createRoleAssignedMember, loginAs } = require('./helpers/factory');
const openPlaces = require('../modules/research/openPlacesService');
const { compareNames, matchPlaces } = require('../modules/research/openPlacesMatch');
const { toRow, tileFor } = require('../modules/research/openPlacesLoader');
const research = require('../modules/research/researchService');
const { nameKey } = require('../core/text/nameKey');
const { flushBackgroundWork } = require('../core/jobs/background');

const HERE = { lat: 41.09, lng: -73.918 };
const TILE = tileFor(HERE.lat, HERE.lng);
let agency;
let sales;
let qualifier;

async function member(roleKeys) {
  const { user, password } = await createRoleAssignedMember(sequelize.models, { organizationId: agency.id, roleKeys });
  const login = await loginAs(app, user.email, password);
  return (method, url, body) => {
    const req = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${login.token}`).set('X-Organization-Id', agency.id);
    return body ? req.send(body) : req;
  };
}

let n = 0;
function listed(name, extra = {}) {
  n += 1;
  return {
    tile: TILE, id: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`, name, nameKey: nameKey(name), locality: 'Nyack', region: 'NY', lat: HERE.lat, lng: HERE.lng, phones: null, websites: null, socials: null, emails: null, confidence: 0.9, ...extra,
  };
}

const area = (tile, extra = {}) => OpenPlaceArea.create({ tile, status: 'ready', release: '2026-12-16.0', rowCount: 1, loadedAt: new Date(), lastUsedAt: new Date(), ...extra });

/** A saved business with a position, researched through the real job. */
async function researched(name, { phone = null, website = null, org = {}, position = HERE } = {}) {
  const organization = await createOrganization(sequelize.models, { type: 'prospect', name });
  await organization.update({ managingAgencyOrganizationId: agency.id, city: 'Nyack', state: 'NY', phone, website, ...org });
  const lead = await Lead.create({ name, latitude: position?.lat ?? null, longitude: position?.lng ?? null });
  const opportunity = await Opportunity.create({ agencyOrganizationId: agency.id, organizationId: organization.id, name, sourceLeadId: lead.id, stage: 'new' });
  await research.startResearch(organization, { agencyId: agency.id });
  await flushBackgroundWork();
  return {
    organization: await organization.reload(), opportunity, points: await ContactPoint.findAll({ where: { organizationId: organization.id } }), run: await research.latestRun(organization.id),
  };
}

beforeAll(async () => {
  agency = await createOrganization(sequelize.models, { type: 'agency' });
  sales = await member(['sales_representative']);
  qualifier = await member(['lead_qualifier']);
  for (const tile of openPlaces.tilesAround(HERE)) await area(tile); // eslint-disable-line no-await-in-loop
});

afterEach(() => openPlaces.setRunnerForTests(null));
afterAll(() => sequelize.close());

describe('Matching names', () => {
  test.each([
    ['KŌHT by Nail Spa', 'Koht by Nail Spa', 'strong'],
    ['Dom & Vinnies Pizzeria', 'Dom & Vinnies Restaurant', 'partial'],
    ['Solicito and Son Landscape Contracting', 'Solicito & Son Landscaping', 'strong'],
    ["Tony's", "Tony's Pizzeria", 'strong'],
    ['Westchester Nails', 'Westchester Roofing', 'partial'],
    ['Hudson Valley Real Estate', 'Hudson Valley Pizza', 'partial'],
    ['Westchester Mall', 'QQ Nails & Spa (Westchester Mall 3rd floor)', 'none'],
    ['Unisex Barber Shop', "Nayte's Unisex Barber Shop Inc.", 'trade'],
    ['Target', 'Fresh Cuts', 'none'],
    ['Nyack Diner', 'Nyack Roofing', 'none'],
  ])('%s vs %s → %s', (a, b, expected) => {
    expect(compareNames(a, b, 'Nyack NY')).toBe(expected);
  });

  test('a shared phone number is only a lead when the name differs, and never from far away', () => {
    const facts = { name: 'Los Dos Plebes', phone: '(845) 555-0101', city: 'Nyack' };
    const row = listed('Antojitos Mi Rancho', { phones: ['8455550101'] });
    expect(matchPlaces([row], facts, HERE)[0]).toMatchObject({ confidence: 'possible', match: 'phone' });
    expect(matchPlaces([{ ...row, lat: 40.7, lng: -73.95 }], facts, HERE)).toEqual([]);
    expect(matchPlaces([{ ...row, name: 'Los Dos Plebes Deli' }], facts, HERE)[0]).toMatchObject({ confidence: 'likely', match: 'phone_name' });
  });

  test('closed, doubtful and contactless entries are never copied', () => {
    const wanted = new Set([TILE]);
    const place = {
      id: 'x', names: { primary: 'River Cafe' }, confidence: 0.9, socials: ['https://www.facebook.com/123456789'], bbox: { xmin: HERE.lng, ymin: HERE.lat }, phones: ['+1 845-555-0102'], addresses: [{ locality: 'Nyack', region: 'US-NY' }],
    };
    expect(toRow(place, wanted)).toMatchObject({ tile: TILE, phones: ['8455550102'], region: 'NY', nameKey: 'river cafe' });
    expect(toRow({ ...place, operating_status: 'permanently_closed' }, wanted)).toBeNull();
    expect(toRow({ ...place, confidence: 0.2 }, wanted)).toBeNull();
    expect(toRow({ ...place, socials: null }, wanted)).toBeNull();
    expect(toRow(place, new Set(['1:1']))).toBeNull();
  });
});

describe('Research fills gaps from the public business list', () => {
  test('a page and email are added as likely, waiting for a person: nothing is main or copied to the business', async () => {
    await OpenPlace.create(listed('Maple Barber Shop', { phones: ['8455550110'], socials: ['https://www.facebook.com/304322059611955'], emails: ['maplebarber@gmail.com', 'agent@otherrealty.example'] }));
    const { organization, points, run } = await researched('Maple Barber Shop', { phone: '(845) 555-0110' });
    const facebook = points.find((p) => p.kind === 'facebook');
    expect(facebook).toMatchObject({
      source: 'open_data', confidence: 'likely', isPrimary: false, label: 'Maple Barber Shop', url: 'https://www.facebook.com/304322059611955',
    });
    expect(facebook.evidence).toMatch(/same phone number/);
    expect(points.find((p) => p.value === 'maplebarber@gmail.com')).toMatchObject({ confidence: 'likely', isPrimary: false });
    expect(points.find((p) => p.value === 'agent@otherrealty.example')).toMatchObject({ confidence: 'possible' }); // someone else's domain
    expect(organization.email).toBeNull();
    expect(organization.facebookUrl).toBeNull();
    expect(run.steps.find((s) => s.key === 'list')).toMatchObject({ status: 'done' });
    expect(run.outcome.contactable).toBe(true);
  });

  test('confirming one makes it the main contact; one marked "not theirs" never comes back', async () => {
    await OpenPlace.create(listed('Corner Nail Studio', { phones: ['8455550111'], socials: ['https://www.facebook.com/cornernailstudio'], emails: ['cornernails@gmail.com'] }));
    const { organization, opportunity, points } = await researched('Corner Nail Studio', { phone: '(845) 555-0111' });
    const email = points.find((p) => p.kind === 'email');
    const facebook = points.find((p) => p.kind === 'facebook');
    await qualifier('post', `/sales/leads/${opportunity.id}/contact-points/${email.id}/confirm`).expect((res) => { if (![403, 404].includes(res.status)) throw new Error(`qualifier got ${res.status}`); });
    await sales('post', `/sales/leads/${opportunity.id}/contact-points/${email.id}/confirm`).expect(200);
    await sales('post', `/sales/leads/${opportunity.id}/contact-points/${facebook.id}/reject`).expect(200);
    expect((await Organization.findByPk(organization.id)).email).toBe('cornernails@gmail.com');
    await research.startResearch(await Organization.findByPk(organization.id), { agencyId: agency.id });
    await flushBackgroundWork();
    expect((await ContactPoint.findByPk(facebook.id)).status).toBe('rejected');
    expect(await ContactPoint.findByPk(email.id)).toMatchObject({ confidence: 'confirmed', isPrimary: true });
  });

  test('details already on file are left alone', async () => {
    await OpenPlace.create(listed('Riverside Deli', { phones: ['8455550112'], socials: ['https://www.facebook.com/someoneelse123'], emails: ['old@gmail.com'] }));
    const { organization, points } = await researched('Riverside Deli', { phone: '(845) 555-0112', org: { email: 'owner@riversidedeli.example', facebookUrl: 'https://www.facebook.com/riversidedeli', detailsSource: { email: 'manual', facebook: 'manual' } } });
    expect(points.filter((p) => p.source === 'open_data')).toEqual([]);
    expect(organization).toMatchObject({ email: 'owner@riversidedeli.example', facebookUrl: 'https://www.facebook.com/riversidedeli' });
  });

  test('a website Google doesn’t list is read, one level less certain, and "no website" isn’t claimed', async () => {
    mockSites.set('cedarlawn.example', {
      status: 'ok', startUrl: 'https://cedarlawn.example/', finalUrl: 'https://cedarlawn.example/', siteDomain: 'cedarlawn.example', secure: true, pages: [{ url: 'https://cedarlawn.example/', ok: true }], facts: [{
        url: 'https://cedarlawn.example/', emails: [{ email: 'info@cedarlawn.example', via: 'mailto', context: 'Email us', sameDomain: true, preferred: true }], phones: [], socials: [], forms: [], signals: { viewport: true, builders: [], booking: [], ordering: [], ecommerce: [] }, jsonLd: null, title: 'Cedar Lawn', excerpt: 'Lawn care',
      }], error: null,
    });
    await OpenPlace.create(listed('Cedar Lawn Care', { phones: ['8455550113'], websites: ['https://cedarlawn.example'], socials: ['https://www.facebook.com/cedarlawncare'] }));
    const { points, run, organization } = await researched('Cedar Lawn Care', { phone: '(845) 555-0113' });
    expect(run.outcome.website).toMatchObject({ foundVia: 'open_data', status: 'ok' });
    expect(points.find((p) => p.value === 'info@cedarlawn.example')).toMatchObject({ confidence: 'likely', isPrimary: false });
    const { Finding } = sequelize.models;
    expect(await Finding.count({ where: { organizationId: organization.id, checkKey: 'no_website' } })).toBe(0);
  });

  test('a business added by hand matches by exact name and town', async () => {
    await OpenPlace.create(listed('Harbor Light Bakery', { socials: ['https://www.facebook.com/harborlightbakery'] }));
    const { points } = await researched('Harbor Light Bakery', { position: null });
    expect(points.find((p) => p.kind === 'facebook')).toMatchObject({ confidence: 'likely', source: 'open_data' });
    const other = await researched('Harbor Light Roofing', { position: null });
    expect(other.points.filter((p) => p.source === 'open_data')).toEqual([]);
  });
});

describe('Nightly catch-up for businesses with no way to reach them', () => {
  test('checks the stuck ones once, and leaves contacted, closed and do-not-contact ones alone', async () => {
    const old = new Date(Date.now() - 5 * 24 * 3600 * 1000);
    const stuck = await researched('Juniper Pet Grooming', { phone: '(845) 555-0120' });
    const closed = await researched('Juniper Auto Glass', { phone: '(845) 555-0121' });
    const optedOut = await researched('Juniper Tax Office', { phone: '(845) 555-0122' });
    expect(stuck.points.some((p) => p.kind === 'facebook')).toBe(false);
    await closed.opportunity.update({ stage: 'lost' });
    await optedOut.opportunity.update({ doNotContact: true });
    // As if they were researched before the list existed.
    await sequelize.query('UPDATE "ResearchRuns" SET "steps" = \'[]\', "createdAt" = :old', { replacements: { old } });
    await OpenPlace.bulkCreate([['Juniper Pet Grooming', '8455550120'], ['Juniper Auto Glass', '8455550121'], ['Juniper Tax Office', '8455550122']]
      .map(([name, phone]) => listed(name, { phones: [phone], socials: [`https://www.facebook.com/${name.replace(/ /g, '').toLowerCase()}`] })));

    const result = await research.catchUp();
    expect(result.found).toBe(1);
    const pagesOf = (b) => ContactPoint.count({ where: { organizationId: b.organization.id, kind: 'facebook', source: 'open_data' } });
    expect([await pagesOf(stuck), await pagesOf(closed), await pagesOf(optedOut)]).toEqual([1, 0, 0]);
    expect((await research.catchUp()).checked).toBe(0); // reachable now, or checked recently
  });
});

describe('Loading areas', () => {
  const AWAY = { lat: 35.1, lng: -80.8 };
  const tile = tileFor(AWAY.lat, AWAY.lng);

  test('an area is loaded once, however many businesses ask for it', async () => {
    const runner = jest.fn(async (tiles) => {
      await OpenPlaceArea.bulkCreate(tiles.map((t) => ({ tile: t, status: 'ready', release: '2026-12-16.0', rowCount: 1, lastUsedAt: new Date() })));
      await OpenPlace.create(listed('Queen City Tacos', { tile, ...AWAY, locality: 'Charlotte', region: 'NC', phones: ['7045550100'], socials: ['https://www.facebook.com/queencitytacos'] }));
      return { ok: true, release: '2026-12-16.0', counts: { [tile]: 1 } };
    });
    openPlaces.setRunnerForTests(runner);
    const ask = () => openPlaces.lookup({ name: 'Queen City Tacos', phone: '704-555-0100', city: 'Charlotte', state: 'NC', position: AWAY });
    const [a, b] = await Promise.all([ask(), ask()]);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(a.matches[0].place.name).toBe('Queen City Tacos');
    expect(b.status).toBe('checked');
    await openPlaces.preload([{ latitude: AWAY.lat, longitude: AWAY.lng }]);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  test('a failed load never stops research, and isn’t retried straight away', async () => {
    const runner = jest.fn(async () => ({ ok: false, error: 'offline' }));
    openPlaces.setRunnerForTests(runner);
    const position = { lat: 30.1, lng: -97.6 };
    expect(await openPlaces.lookup({ name: 'Lone Star Diner', position })).toEqual({ status: 'unavailable', matches: [] });
    await openPlaces.lookup({ name: 'Lone Star Diner', position });
    expect(runner).toHaveBeenCalledTimes(1);
    const { run } = await researched('Lone Star Diner', { position });
    expect(run.status).not.toBe('failed');
    expect(run.steps.find((s) => s.key === 'list')).toMatchObject({ status: 'skipped' });
  });

  test('the least recently used areas go first when the limit is reached', async () => {
    process.env.OPEN_PLACES_MAX_ROWS = '1000';
    await area('1:1', { rowCount: 900, lastUsedAt: new Date('2026-01-01') });
    await OpenPlace.create(listed('Old Place', { tile: '1:1', lat: 0.3, lng: 0.3, socials: ['x'] }));
    openPlaces.setRunnerForTests(async (tiles) => {
      await OpenPlaceArea.bulkCreate(tiles.map((t) => ({ tile: t, status: 'ready', release: '2026-12-16.0', rowCount: 300, lastUsedAt: new Date() })));
      return { ok: true, counts: {} };
    });
    await openPlaces.lookup({ name: 'New Area Cafe', position: { lat: 33.6, lng: -84.4 } });
    delete process.env.OPEN_PLACES_MAX_ROWS;
    expect(await OpenPlaceArea.count({ where: { tile: '1:1' } })).toBe(0);
    expect(await OpenPlace.count({ where: { tile: '1:1' } })).toBe(0);
    expect(await OpenPlaceArea.count({ where: { tile: TILE } })).toBe(1);
  });
});
