'use strict';

const { Op } = require('sequelize');
const {
  SuppressionEntry, Opportunity, Contact, ContactPoint,
} = require('../../models');

/**
 * The do-not-contact list (V2 Phase 4, plan §8): addresses, domains, phones
 * and businesses that must never be contacted again. Opt-out replies and
 * bounces add to it automatically; sending checks it first.
 */

function normalise(kind, value) {
  const v = String(value || '').trim().toLowerCase();
  if (kind === 'domain') return v.replace(/^@/, '').replace(/^www\./, '');
  if (kind === 'phone') return v.replace(/\D/g, '');
  return v;
}

/** Adds an entry; adding the same thing twice is a no-op. */
async function add({
  agencyId, kind, value, reason = null, source = 'manual', organizationId = null, userId = null,
}, { transaction } = {}) {
  const v = normalise(kind, value);
  if (!v) return null;
  const [entry] = await SuppressionEntry.findOrCreate({
    where: { agencyOrganizationId: agencyId, kind, value: v },
    defaults: {
      reason: reason ? String(reason).slice(0, 300) : null, source, organizationId, createdByUserId: userId,
    },
    ...(transaction ? { transaction } : {}),
  });
  return entry;
}

/** The entry that blocks this email address (by address or by its domain), or null. */
async function findForEmail(agencyId, email) {
  const address = normalise('email', email);
  if (!address.includes('@')) return null;
  const domain = address.split('@').pop();
  return SuppressionEntry.findOne({
    where: {
      agencyOrganizationId: agencyId,
      [Op.or]: [{ kind: 'email', value: address }, { kind: 'domain', value: domain }],
    },
  });
}

/**
 * Someone asked not to be contacted (by reply or text): the address goes on
 * the list, the business and all its open deals become do-not-contact, and
 * pending follow-ups stop.
 */
async function optOut({
  agencyId, opportunity, email = null, contactId = null, reason, source = 'reply', userId = null,
}) {
  if (email) {
    await add({
      agencyId, kind: 'email', value: email, reason, source, organizationId: opportunity.organizationId, userId,
    });
    await ContactPoint.update({ status: 'opted_out' }, {
      where: { agencyOrganizationId: agencyId, organizationId: opportunity.organizationId, kind: 'email', value: { [Op.iLike]: String(email).trim() } },
    });
  }
  const now = new Date();
  const stop = {
    doNotContact: true, doNotContactAt: now, doNotContactReason: String(reason).slice(0, 500), nextActionAt: null, nextActionType: null, nextActionNote: null,
  };
  await opportunity.update({
    ...stop, replyNeededSince: null, lastInteractionAt: now, lastInteractionSummary: 'Asked not to be contacted',
  });
  await Opportunity.update(stop, {
    where: {
      agencyOrganizationId: agencyId, organizationId: opportunity.organizationId, doNotContact: false, deletedAt: null,
    },
  });
  if (contactId) await Contact.update({ doNotContact: true }, { where: { id: contactId } });
}

module.exports = {
  add, findForEmail, optOut, normalise,
};
