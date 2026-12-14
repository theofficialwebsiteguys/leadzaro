'use strict';

const { Op } = require('sequelize');
const { ProjectKickoff, ProjectKickoffAccessToken } = require('../../models');
const { env } = require('../../core/config/env');
const { generateRawToken, hashToken } = require('../../core/security/tokens');

/**
 * Client access to a kickoff (ADR 0018) without an account: an opaque,
 * expiring bearer token sent in the X-Kickoff-Token header. The raw token
 * is returned once; only its hash is stored. Every request resolves the
 * kickoff from the token alone — a kickoff id from the client is never
 * trusted — so one client can never read or change another's kickoff.
 */

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const HEADER = 'x-kickoff-token';

async function issueToken(kickoffId, purpose, { transaction } = {}) {
  const raw = generateRawToken(32);
  const expiresAt = new Date(Date.now() + env.KICKOFF_ACCESS_TTL_DAYS * 86400000);
  await ProjectKickoffAccessToken.create({
    kickoffId, tokenHash: hashToken(raw), purpose, expiresAt,
  }, { transaction });
  return { token: raw, expiresAt };
}

/** The kickoff a raw token opens, or null for a missing, malformed, expired or revoked token. */
async function resolveToken(raw) {
  if (typeof raw !== 'string' || !TOKEN_PATTERN.test(raw)) return null;
  const row = await ProjectKickoffAccessToken.findOne({
    where: { tokenHash: hashToken(raw), revokedAt: null, expiresAt: { [Op.gt]: new Date() } },
  });
  if (!row) return null;
  const kickoff = await ProjectKickoff.findByPk(row.kickoffId);
  if (!kickoff) return null;
  // Throttled so an open page polling for payment doesn't write on every request.
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60000) await row.update({ lastUsedAt: new Date() });
  return { kickoff, access: row };
}

/** Express middleware: 401 unless the request carries a valid kickoff token. */
function requireKickoffAccess() {
  return async (req, res, next) => {
    try {
      const resolved = await resolveToken(req.get(HEADER));
      if (!resolved) {
        return res.status(401).json({
          success: false, code: 'access_expired', message: 'This link has expired or isn’t valid. Request a new link with your email address.',
        });
      }
      req.kickoff = resolved.kickoff;
      req.kickoffAccess = resolved.access;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = {
  issueToken, resolveToken, requireKickoffAccess, HEADER,
};
