'use strict';

const { Op } = require('sequelize');
const { sequelize, ApiUsageEvent, Organization } = require('../../models');

/**
 * The cost ledger and budget guard for paid APIs (Leadzaro V2, ADR 0019).
 *
 * Every paid call asks `reserve()` first. The estimated cost is written to
 * the ledger before the call is made, so a budget holds even when the call
 * fails or the process restarts. When a budget is used up the call is
 * skipped and the caller says so; manual work always continues.
 *
 * Budgets (dollars; an agency can override any of them in
 * Organization.settings.budgets):
 *   monthly.<provider>  spend per calendar month (UTC) per provider
 *   daily               spend per UTC day across all providers
 *   perBusiness         spend per business per research run
 */

const DEFAULT_BUDGETS = {
  monthly: {
    brave: 5, serper: 2.5, anthropic: 20, google_places: 0, email_verify: 5,
  },
  daily: 1.5,
  perBusiness: 0.02,
};

const MICROS = 1000000;
const toMicros = (dollars) => Math.round(Number(dollars) * MICROS);

function budgetsFor(settings) {
  const own = settings?.budgets || {};
  const monthly = { ...DEFAULT_BUDGETS.monthly };
  for (const [provider, value] of Object.entries(own.monthly || {})) {
    if (Number.isFinite(Number(value)) && Number(value) >= 0) monthly[provider] = Number(value);
  }
  const pick = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback);
  return {
    monthly,
    daily: pick(own.daily, DEFAULT_BUDGETS.daily),
    perBusiness: pick(own.perBusiness, DEFAULT_BUDGETS.perBusiness),
  };
}

function monthStart(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

function dayStart(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

async function sumMicros(where, transaction) {
  const total = await ApiUsageEvent.sum('costMicros', { where, transaction });
  return Number(total) || 0;
}

/**
 * Records a paid call if every budget allows it.
 * Returns { ok: true, eventId } or { ok: false, reason }.
 */
async function reserve({
  agencyOrganizationId, provider, operation, costMicros = 0, units = 1, organizationId = null, researchRunId = null, userId = null, metadata = {},
}) {
  if (!agencyOrganizationId) return { ok: false, reason: 'no_agency' };
  const cost = Math.max(0, Math.round(costMicros));
  return sequelize.transaction(async (transaction) => {
    // One reservation at a time per agency, so two jobs can't both squeeze under the limit.
    await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:key))', { replacements: { key: `usage:${agencyOrganizationId}` }, transaction });
    if (cost > 0) {
      const agency = await Organization.findByPk(agencyOrganizationId, { attributes: ['id', 'settings'], transaction });
      const budgets = budgetsFor(agency?.settings);
      const monthlyLimit = toMicros(budgets.monthly[provider] ?? 0);
      const base = { agencyOrganizationId };
      const monthSpent = await sumMicros({ ...base, provider, createdAt: { [Op.gte]: monthStart() } }, transaction);
      if (monthSpent + cost > monthlyLimit) return { ok: false, reason: 'monthly', provider };
      const daySpent = await sumMicros({ ...base, createdAt: { [Op.gte]: dayStart() } }, transaction);
      if (daySpent + cost > toMicros(budgets.daily)) return { ok: false, reason: 'daily', provider };
      if (researchRunId) {
        const runSpent = await sumMicros({ ...base, researchRunId }, transaction);
        if (runSpent + cost > toMicros(budgets.perBusiness)) return { ok: false, reason: 'per_business', provider };
      }
    }
    const event = await ApiUsageEvent.create({
      agencyOrganizationId, provider, operation, units, costMicros: cost, organizationId, researchRunId, userId, metadata,
    }, { transaction });
    return { ok: true, eventId: event.id };
  });
}

/** The `spend(provider, operation, costMicros)` callback the research engine asks before each paid call. */
function spenderFor({
  agencyOrganizationId, organizationId = null, researchRunId = null, userId = null,
}) {
  return async (provider, operation, costMicros) => {
    try {
      const res = await reserve({
        agencyOrganizationId, provider, operation, costMicros, organizationId, researchRunId, userId,
      });
      return res.ok;
    } catch (err) {
      // If the ledger can't be written, the paid call is not made.
      // eslint-disable-next-line no-console
      console.error(`[usage] could not record ${provider} ${operation}: ${err.name}`);
      return false;
    }
  };
}

/** This month's spend per provider against its budget, for settings and reports. */
async function monthSummary(agencyOrganizationId) {
  const agency = await Organization.findByPk(agencyOrganizationId, { attributes: ['id', 'settings'] });
  const budgets = budgetsFor(agency?.settings);
  const rows = await ApiUsageEvent.findAll({
    where: { agencyOrganizationId, createdAt: { [Op.gte]: monthStart() } },
    attributes: ['provider', [sequelize.fn('SUM', sequelize.col('costMicros')), 'micros'], [sequelize.fn('SUM', sequelize.col('units')), 'units']],
    group: ['provider'],
    raw: true,
  });
  const byProvider = Object.fromEntries(rows.map((r) => [r.provider, { spent: Number(r.micros) / MICROS, units: Number(r.units) }]));
  const providers = [...new Set([...Object.keys(budgets.monthly), ...Object.keys(byProvider)])];
  return {
    since: monthStart().toISOString(),
    daily: budgets.daily,
    perBusiness: budgets.perBusiness,
    providers: providers.map((p) => ({
      provider: p, budget: budgets.monthly[p] ?? 0, spent: byProvider[p]?.spent || 0, units: byProvider[p]?.units || 0,
    })),
  };
}

module.exports = {
  DEFAULT_BUDGETS, budgetsFor, reserve, spenderFor, monthSummary,
};
