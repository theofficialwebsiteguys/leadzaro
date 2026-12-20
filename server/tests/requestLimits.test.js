'use strict';

/**
 * Request limits are per person. A whole office shares one internet address,
 * so one person working through Reach out must never lock out the others, and
 * a normal working session must never reach the limit at all.
 */
const request = require('supertest');
const app = require('../app');
const { sequelize } = require('../models');
const { signToken } = require('../config/jwt');
const { createOrganization, createRoleAssignedMember, loginAs } = require('./helpers/factory');

afterAll(() => sequelize.close());

const PERSON = 300;
const ADDRESS = 200;

/** Sends `count` requests a few at a time and returns their status codes. */
async function send(count, token) {
  const statuses = [];
  while (statuses.length < count) {
    const batch = Math.min(20, count - statuses.length);
    statuses.push(...await Promise.all(Array.from({ length: batch }, async () => {
      const req = request(app).get('/api/health');
      return (await (token ? req.set('Authorization', `Bearer ${token}`) : req)).status;
    })));
  }
  return statuses;
}

const refused = (statuses) => statuses.filter((s) => s === 429).length;

it('limits each person separately, and clears within a minute', async () => {
  const alex = signToken({ id: 'person-alex' });
  const sam = signToken({ id: 'person-sam' });
  expect(refused(await send(PERSON, alex))).toBe(0);

  const over = await request(app).get('/api/health').set('Authorization', `Bearer ${alex}`);
  expect(over.status).toBe(429);
  expect(over.body.message).toMatch(/wait a minute/i);
  expect(Number(over.headers['retry-after'])).toBeLessThanOrEqual(60);

  // Same office, same address: not affected.
  expect(refused(await send(20, sam))).toBe(0);
});

it('keeps an expired sign-in in that person\'s own allowance, so it can be renewed', async () => {
  const expired = signToken({ id: 'person-expired' }, { expiresIn: -60 });
  const res = await request(app).get('/api/health').set('Authorization', `Bearer ${expired}`);
  expect(Number(res.headers['ratelimit-limit'])).toBe(PERSON);
  // Counting a request never signs anyone in.
  expect((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${expired}`)).status).toBe(401);
});

it('gives a made-up token no allowance of its own, and signed-in people still work', async () => {
  const org = await createOrganization(sequelize.models);
  const { user, password } = await createRoleAssignedMember(sequelize.models, { organizationId: org.id, roleKeys: ['sales_representative'] });
  const { token } = await loginAs(app, user.email, password);

  const forged = (i) => `${signToken({ id: `forged-${i}` }).split('.').slice(0, 2).join('.')}.invalid`;
  const res = await request(app).get('/api/health').set('Authorization', `Bearer ${forged(0)}`);
  expect(Number(res.headers['ratelimit-limit'])).toBe(ADDRESS);

  const statuses = [];
  for (let i = 1; i <= ADDRESS; i += 1) {
    statuses.push((await request(app).get('/api/health').set('Authorization', `Bearer ${forged(i)}`)).status);
  }
  expect(refused(statuses)).toBeGreaterThan(0);

  // The address is used up, yet a signed-in person there carries on.
  expect((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${token}`)).status).toBe(200);
});
