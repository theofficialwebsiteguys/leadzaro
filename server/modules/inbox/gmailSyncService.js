'use strict';

const { Op } = require('sequelize');
const {
  sequelize, UserMailboxConnection, OutreachActivity, Opportunity, Organization, ContactPoint,
} = require('../../models');
const gmail = require('../mailbox/gmailConnectionService');
const { defineJob, scheduleJob } = require('../../core/jobs/queue');
const { notify } = require('../../core/notifications/notificationService');
const { isUniqueViolation } = require('../sales/salesCommon');
const suppression = require('./suppressionService');
const intents = require('./replyIntentService');

/**
 * Gmail reply sync (V2 Phase 4, plan §8). Every few minutes each connected
 * mailbox that granted gmail.readonly is checked for new messages since the
 * last check (history.list). Only messages that belong to a business we
 * contacted are imported:
 *   1. a message in the same Gmail thread as an email we sent, or
 *   2. a message from an email address on file for a business we contacted.
 * Everything else — personal mail, other customers — is never stored.
 *
 * A bounce marks the address bad and suppresses it. An opt-out ("no
 * thanks", "remove me") suppresses the address and makes the business
 * do-not-contact. Any other reply puts the deal in "needs reply", with its
 * intent (AI) and a suggested next step, and notifies the owner.
 */

const JOB = 'inbox.gmail-sync';
const CATCH_UP_DAYS = 14;
const MAX_MESSAGES = 200;
const BOUNCE_FROM = /^(mailer-daemon|postmaster)@/i;
const BOUNCE_SUBJECT = /(delivery status notification|undeliver|delivery (has )?failed|returned mail|failure notice)/i;

function log(message) {
  // eslint-disable-next-line no-console
  console.log(`[inbox] ${message}`);
}

function header(msg, name) {
  const h = (msg.payload?.headers || []).find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? String(h.value || '') : '';
}

function addressOf(value) {
  const m = /<([^>]+)>/.exec(value);
  return String(m ? m[1] : value).trim().toLowerCase();
}

function decode(data) {
  return data ? Buffer.from(data, 'base64url').toString('utf8') : '';
}

/** The plain-text body (or the HTML one, stripped). */
function textOf(payload) {
  if (!payload) return '';
  const parts = [];
  const walk = (part) => {
    if (!part) return;
    if (part.parts) part.parts.forEach(walk);
    else parts.push(part);
  };
  walk(payload);
  const plain = parts.find((p) => p.mimeType === 'text/plain' && p.body?.data);
  if (plain) return decode(plain.body.data);
  const html = parts.find((p) => p.mimeType === 'text/html' && p.body?.data);
  if (html) {
    return decode(html.body.data).replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n').replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, '\'').replace(/&quot;/g, '"');
  }
  return '';
}

/** Only what they wrote: the quoted earlier message is cut off. */
function stripQuoted(text) {
  let body = String(text || '').replace(/\r\n/g, '\n');
  const cut = body.search(/^(On .{3,200}wrote:|-{2,} ?Original Message ?-{2,}|From: .+|Sent from my \w+)/m);
  if (cut > 0) body = body.slice(0, cut);
  return body.split('\n').filter((line) => !line.startsWith('>')).join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 5000);
}

function equalsLower(column, value) {
  return sequelize.where(sequelize.fn('lower', sequelize.col(column)), String(value).toLowerCase());
}

/** The deal a message belongs to, with the email we sent it about (if known), or null. */
async function matchMessage(connection, { threadId, from }) {
  const agencyId = connection.agencyOrganizationId;
  const inThread = await OutreachActivity.findOne({
    where: {
      organizationId: agencyId, providerThreadId: threadId, direction: 'outbound', opportunityId: { [Op.ne]: null },
    },
    order: [['createdAt', 'DESC']],
  });
  if (inThread) return { opportunityId: inThread.opportunityId, sent: inThread };
  if (BOUNCE_FROM.test(from)) return null;

  const lastEmailed = await OutreachActivity.findOne({
    where: {
      organizationId: agencyId, direction: 'outbound', channel: 'email', opportunityId: { [Op.ne]: null }, [Op.and]: [equalsLower('toAddress', from)],
    },
    order: [['createdAt', 'DESC']],
  });
  if (lastEmailed) return { opportunityId: lastEmailed.opportunityId, sent: lastEmailed };

  const [points, orgs] = await Promise.all([
    ContactPoint.findAll({ where: { agencyOrganizationId: agencyId, kind: 'email', [Op.and]: [equalsLower('value', from)] }, attributes: ['organizationId'] }),
    Organization.findAll({ where: { managingAgencyOrganizationId: agencyId, [Op.and]: [equalsLower('email', from)] }, attributes: ['id'] }),
  ]);
  const orgIds = [...new Set([...points.map((p) => p.organizationId), ...orgs.map((o) => o.id)])];
  if (!orgIds.length) return null;
  const opportunity = await Opportunity.findOne({
    where: { agencyOrganizationId: agencyId, organizationId: { [Op.in]: orgIds }, deletedAt: null },
    order: [['updatedAt', 'DESC']],
  });
  if (!opportunity) return null;
  // Only businesses we actually reached out to, on any channel.
  const contacted = await OutreachActivity.count({ where: { opportunityId: opportunity.id, direction: 'outbound' } });
  return contacted ? { opportunityId: opportunity.id, sent: null } : null;
}

async function recordBounce(connection, opportunity, sent, detail) {
  if (!sent || sent.status === 'bounced') return false;
  const agencyId = connection.agencyOrganizationId;
  await sent.update({ status: 'bounced', errorMessage: `Bounced: ${detail}`.slice(0, 500) });
  const address = sent.toAddress ? addressOf(sent.toAddress) : null;
  if (address) {
    await suppression.add({
      agencyId, kind: 'email', value: address, reason: 'Bounced', source: 'bounce', organizationId: opportunity.organizationId,
    });
    await ContactPoint.update({ status: 'bounced', verification: 'bounced' }, {
      where: {
        agencyOrganizationId: agencyId, organizationId: opportunity.organizationId, kind: 'email', [Op.and]: [equalsLower('value', address)],
      },
    });
  }
  await opportunity.update({ lastInteractionAt: new Date(), lastInteractionSummary: `Email to ${address || 'them'} bounced` });
  const recipient = opportunity.assignedToUserId || sent.userId;
  if (recipient) {
    await notify({
      userId: recipient, organizationId: agencyId, type: 'sales.reply', title: `Email bounced: ${address || 'unknown address'}`, body: 'The address didn’t accept the email. Find another way to reach them.', data: { opportunityId: opportunity.id },
    }).catch(() => null);
  }
  return true;
}

async function processMessage(api, connection, id, stats) {
  const { data: msg } = await api.users.messages.get({ userId: 'me', id, format: 'full' });
  const labels = msg.labelIds || [];
  if (labels.includes('SENT') || labels.includes('DRAFT') || labels.includes('SPAM')) return;
  const from = addressOf(header(msg, 'From'));
  if (!from || from === String(connection.email).toLowerCase()) return;
  const match = await matchMessage(connection, { threadId: msg.threadId, from });
  if (!match) return;
  const agencyId = connection.agencyOrganizationId;
  const opportunity = await Opportunity.findOne({ where: { id: match.opportunityId, agencyOrganizationId: agencyId, deletedAt: null } });
  if (!opportunity) return;

  const subject = header(msg, 'Subject').slice(0, 300);
  const text = stripQuoted(textOf(msg.payload)) || String(msg.snippet || '').slice(0, 500);
  const at = msg.internalDate ? new Date(Number(msg.internalDate)) : new Date();

  if (BOUNCE_FROM.test(from) || (match.sent && BOUNCE_SUBJECT.test(subject) && !match.sent.toAddress?.toLowerCase().includes(from))) {
    if (await recordBounce(connection, opportunity, match.sent, subject || 'delivery failed')) stats.bounces += 1;
    return;
  }

  let activity;
  try {
    activity = await OutreachActivity.create({
      organizationId: agencyId,
      userId: connection.userId,
      leadId: opportunity.sourceLeadId || null,
      opportunityId: opportunity.id,
      contactId: match.sent?.contactId || null,
      type: 'email',
      channel: 'email',
      direction: 'inbound',
      origin: 'platform',
      outcome: 'replied',
      status: 'received',
      subject,
      body: text,
      fromAddress: from,
      toAddress: connection.email,
      provider: 'gmail',
      providerMessageId: msg.id,
      providerThreadId: msg.threadId,
      idempotencyKey: `gmail-${connection.id.slice(0, 8)}-${msg.id}`,
      occurredAt: at,
    });
  } catch (err) {
    if (isUniqueViolation(err)) return;
    throw err;
  }
  stats.replies += 1;

  const result = await intents.classify({
    text, subject, agencyId, organizationId: opportunity.organizationId, userId: connection.userId,
  }).catch(() => null);
  const rfcMessageId = header(msg, 'Message-ID').slice(0, 300) || null;
  if (result || rfcMessageId) {
    await activity.update({
      intent: result?.intent || null,
      intentDetail: {
        label: result?.label || null, summary: result?.summary || null, nextStep: result?.nextStep || null, laterDate: result?.laterDate || null, source: result?.source || null, model: result?.model || null, rfcMessageId,
      },
    });
  }

  if (result?.intent === 'unsubscribe') {
    await suppression.optOut({
      agencyId, opportunity, email: from, contactId: activity.contactId, reason: `Replied “${text.slice(0, 120)}” by email`, source: 'reply',
    });
    stats.optOuts += 1;
    return;
  }
  if (result?.intent === 'out_of_office') {
    await opportunity.update({ lastInteractionAt: at, lastInteractionSummary: 'Automatic out-of-office reply' });
    return;
  }
  // "Get back to me in March": the follow-up moves to that date (a person still answers the reply).
  const later = result?.intent === 'later' && result.laterDate ? new Date(`${result.laterDate}T15:00:00Z`) : null;
  const snooze = later && later.getTime() > Date.now() && later.getTime() < Date.now() + 400 * 86400000
    ? { nextActionAt: later, nextActionType: 'follow_up', nextActionNote: 'They asked to hear back around then' } : {};
  await opportunity.update({
    ...snooze,
    replyNeededSince: opportunity.replyNeededSince || at,
    lastInteractionAt: at,
    lastInteractionSummary: `Email reply${result ? ` (${result.label.toLowerCase()})` : ''}: ${(result?.summary || text).slice(0, 80)}`,
  });
  const recipient = opportunity.assignedToUserId || connection.userId;
  if (recipient) {
    const organization = await Organization.findByPk(opportunity.organizationId, { attributes: ['name'] });
    await notify({
      userId: recipient, organizationId: agencyId, type: 'sales.reply', title: `New reply from ${organization?.name || 'a lead'}`, body: (result?.summary || text).slice(0, 300), data: { opportunityId: opportunity.id },
    }).catch(() => null);
  }
}

/** New message ids since the last check, and the mailbox position to save. */
async function newMessageIds(api, connection) {
  if (connection.gmailHistoryId) {
    try {
      const ids = [];
      let latest = connection.gmailHistoryId;
      let pageToken;
      do {
        // eslint-disable-next-line no-await-in-loop
        const { data } = await api.users.history.list({
          userId: 'me', startHistoryId: connection.gmailHistoryId, historyTypes: ['messageAdded'], labelId: 'INBOX', maxResults: 100, pageToken,
        });
        for (const h of data.history || []) for (const m of h.messagesAdded || []) ids.push(m.message.id);
        if (data.historyId) latest = data.historyId;
        pageToken = data.nextPageToken;
      } while (pageToken && ids.length < MAX_MESSAGES);
      return { ids, latest };
    } catch (err) {
      // History older than about a week is gone: catch up by date instead.
      if ((err?.code || err?.response?.status) !== 404) throw err;
    }
  }
  const { data: profile } = await api.users.getProfile({ userId: 'me' });
  const { data } = await api.users.messages.list({ userId: 'me', q: `in:inbox newer_than:${CATCH_UP_DAYS}d`, maxResults: 100 });
  return { ids: (data.messages || []).map((m) => m.id), latest: profile.historyId };
}

async function syncConnection(connection) {
  const stats = {
    checked: 0, replies: 0, bounces: 0, optOuts: 0, errors: 0,
  };
  const api = gmail.gmailClientFor(connection);
  if (!api) {
    await connection.update({ lastSyncError: 'The saved connection can no longer be read. Reconnect Gmail.' });
    return { ok: false, ...stats };
  }
  try {
    const { ids, latest } = await newMessageIds(api, connection);
    for (const id of [...new Set(ids)].slice(0, MAX_MESSAGES)) {
      stats.checked += 1;
      try {
        // eslint-disable-next-line no-await-in-loop
        await processMessage(api, connection, id, stats);
      } catch (err) {
        stats.errors += 1;
        log(`message in mailbox ${connection.id} failed: ${err?.code || err?.name || 'error'} ${String(err?.message || '').slice(0, 120)}`);
      }
    }
    // A message that failed is tried again next time (imports are idempotent).
    await connection.update({
      ...(stats.errors ? {} : { gmailHistoryId: String(latest) }),
      lastSyncedAt: new Date(),
      lastSyncError: stats.errors ? `${stats.errors} message(s) couldn’t be read; trying again next time.` : null,
    });
    return { ok: true, ...stats };
  } catch (err) {
    const status = err?.code || err?.response?.status;
    const revoked = status === 401 || err?.response?.data?.error === 'invalid_grant';
    const insufficient = status === 403;
    const message = revoked ? 'Google rejected the saved connection. Reconnect Gmail.'
      : insufficient ? 'Reconnect Gmail and allow Leadzaro to see replies.' : `Gmail: ${String(err?.message || 'sync failed').slice(0, 200)}`;
    await connection.update({
      lastSyncError: message,
      ...(revoked ? { status: 'error', lastErrorMessage: message, lastErrorAt: new Date() } : {}),
    });
    log(`mailbox ${connection.id} sync failed: ${status || err?.name || 'error'}`);
    return { ok: false, error: message, ...stats };
  }
}

/** Every connected mailbox that allows reading replies. */
async function syncAll() {
  const connections = await UserMailboxConnection.findAll({
    where: { provider: 'gmail', status: 'connected', scopes: { [Op.iLike]: `%${gmail.READ_SCOPE}%` } },
  });
  const totals = { mailboxes: connections.length, replies: 0, bounces: 0, optOuts: 0 };
  for (const connection of connections) {
    // eslint-disable-next-line no-await-in-loop
    const r = await syncConnection(connection);
    totals.replies += r.replies;
    totals.bounces += r.bounces;
    totals.optOuts += r.optOuts;
  }
  if (totals.replies || totals.bounces || totals.optOuts) log(`synced ${totals.mailboxes} mailbox(es): ${totals.replies} replies, ${totals.bounces} bounces, ${totals.optOuts} opt-outs`);
  return totals;
}

/** "Check for replies now" for the signed-in person's own mailbox. */
async function syncMine(ctx) {
  const connection = await gmail.findConnection(ctx.userId, ctx.agencyId);
  if (!gmail.canRead(connection)) {
    const err = new Error('Connect Gmail (Settings → My account) and allow Leadzaro to see replies first.');
    err.statusCode = 409;
    throw err;
  }
  return syncConnection(connection);
}

defineJob(JOB, () => syncAll(), { concurrency: 1, retryLimit: 0, expireInSeconds: 240 });
scheduleJob(JOB, '*/5 * * * *');

module.exports = {
  syncAll, syncMine, syncConnection, processMessage, stripQuoted, textOf, matchMessage, JOB,
};
