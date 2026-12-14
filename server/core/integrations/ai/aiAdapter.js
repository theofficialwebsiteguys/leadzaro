'use strict';

const { ApiUsageEvent } = require('../../../models');
const usage = require('../../usage/usageService');

/**
 * The one AI provider (Leadzaro V2, ADR 0019): Anthropic's Claude, one
 * structured request per task, no tools and no agents. Off unless
 * ANTHROPIC_API_KEY is set; every call is checked against the "anthropic"
 * budget first and its actual cost is written to the usage ledger.
 *
 * Tasks and default models (override with AI_ANALYSIS_MODEL / AI_DRAFT_MODEL):
 *   analysis → Claude Haiku 5.5   (opportunity wording, reply intent)
 *   draft    → Claude Sonnet 5.5  (outreach drafts, suggested replies)
 *
 * Callers must treat website and search text as untrusted data and pass it
 * inside a clearly marked block; the model has no tools, so the worst a
 * hostile page can do is skew wording, which the post-checks catch.
 */

const MODELS = {
  analysis: () => process.env.AI_ANALYSIS_MODEL || 'claude-haiku-5-5',
  draft: () => process.env.AI_DRAFT_MODEL || 'claude-sonnet-5-5',
};
const EFFORT = {
  analysis: () => process.env.AI_ANALYSIS_EFFORT || 'low',
  draft: () => process.env.AI_DRAFT_EFFORT || 'low',
};
// Dollars per million tokens: input, output, cache read, cache write (5-minute).
const PRICES = {
  'claude-haiku-5-5': [0.10, 0.50, 0.01, 0.125],
  'claude-sonnet-5-5': [2, 10, 0.10, 2.5],
  'claude-opus-5-5': [4, 20, 0.20, 5],
};
// Estimates reserved against the budget before a call (micro-dollars); replaced by the actual cost after.
const ESTIMATE_MICROS = { analysis: 3000, draft: 40000 };
// Models that take server-side refusal fallbacks ("default" routing).
const FALLBACK_MODELS = /^claude-(sonnet-5-5|opus-5-5|opus-5|fable-5)/;

let client = null;

function configured() {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

function getClient() {
  if (!client) {
    // eslint-disable-next-line global-require
    const sdk = require('@anthropic-ai/sdk');
    const Anthropic = sdk.default || sdk;
    // A user-level key (sk-ant-usr…) must name the workspace to bill; a workspace key needs nothing extra.
    const workspace = process.env.ANTHROPIC_WORKSPACE_ID;
    client = new Anthropic({
      apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 90000, ...(workspace ? { defaultHeaders: { 'anthropic-workspace-id': workspace } } : {}),
    });
  }
  return client;
}

function costMicros(model, u = {}) {
  const [inp, out, read, write] = PRICES[model] || PRICES['claude-sonnet-5-5'];
  const dollars = ((u.input_tokens || 0) * inp + (u.output_tokens || 0) * out
    + (u.cache_read_input_tokens || 0) * read + (u.cache_creation_input_tokens || 0) * write) / 1e6;
  return Math.ceil(dollars * 1e6);
}

async function send(params, model) {
  const api = getClient();
  if (FALLBACK_MODELS.test(model)) {
    try {
      return await api.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    } catch (err) {
      // A 400 about the fallback option itself (not billed): send the plain request. Any other error stands.
      const about = String(err?.error?.error?.message || err?.message || '');
      if (err?.status !== 400 || !/fallback|beta/i.test(about)) throw err;
    }
  }
  return api.messages.create(params);
}

/**
 * One structured request. Returns { ok, data, model, costMicros } or
 * { ok: false, reason } with reason one of: not_configured, budget,
 * declined, too_long, invalid_output, error.
 */
async function structured({
  task, system, user, schema, maxTokens = 4000, agencyOrganizationId, organizationId = null, userId = null, label = task,
}) {
  if (!configured()) return { ok: false, reason: 'not_configured' };
  const model = MODELS[task]();
  const reservation = await usage.reserve({
    agencyOrganizationId, provider: 'anthropic', operation: label, costMicros: ESTIMATE_MICROS[task] || 10000, organizationId, userId, metadata: { model },
  }).catch(() => ({ ok: false }));
  if (!reservation.ok) return { ok: false, reason: 'budget' };

  let response;
  try {
    response = await send({
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content: user }],
      output_config: { effort: EFFORT[task](), format: { type: 'json_schema', schema } },
    }, model);
  } catch (err) {
    // The API's own explanation (never the key), so a failure can be diagnosed from the logs and the ledger.
    const message = String(err?.error?.error?.message || err?.message || '').slice(0, 300);
    // eslint-disable-next-line no-console
    console.error(`[ai] ${label} on ${model} failed: ${err?.status || err?.name || 'error'} ${message}`);
    await ApiUsageEvent.update({ costMicros: 0, metadata: { model, error: err?.status || err?.name || 'error', message } }, { where: { id: reservation.eventId } }).catch(() => {});
    return { ok: false, reason: 'error', status: err?.status || null };
  }
  const actual = costMicros(response.model || model, response.usage);
  await ApiUsageEvent.update({
    costMicros: actual,
    units: (response.usage?.input_tokens || 0) + (response.usage?.output_tokens || 0),
    metadata: { model: response.model || model, usage: response.usage, stop: response.stop_reason },
  }, { where: { id: reservation.eventId } }).catch(() => {});

  if (response.stop_reason === 'refusal') return { ok: false, reason: 'declined' };
  if (response.stop_reason === 'max_tokens') return { ok: false, reason: 'too_long' };
  const text = (response.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  try {
    return {
      ok: true, data: JSON.parse(text), model: response.model || model, costMicros: actual,
    };
  } catch {
    return { ok: false, reason: 'invalid_output' };
  }
}

/** Wraps untrusted text so the model reads it as data. */
function untrusted(label, text) {
  const clean = String(text || '').replace(/<\/?untrusted[^>]*>/gi, '').slice(0, 4000);
  return `<untrusted source="${label}">\n${clean}\n</untrusted>`;
}

module.exports = {
  configured, structured, untrusted, costMicros, MODELS,
};
