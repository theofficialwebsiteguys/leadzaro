'use strict';

const { Op } = require('sequelize');
const { OutreachActivity } = require('../../models');

/**
 * The follow-up sequence (Leadzaro V2, plan §8): after every touch the next
 * one is scheduled, so no business someone has contacted is forgotten.
 *
 *   intro → +4 days: a short nudge → +4 days: try another way to reach them
 *   → +7 days: a last, polite follow-up → parked in nurture for 90 days.
 *
 * Each step is drafted on demand and needs a person to send it; nothing is
 * sent here. The sequence counts only touches since their last reply, so a
 * conversation that goes quiet restarts gently. It never runs for a business
 * that is do-not-contact, won or lost, or that is waiting on our reply.
 */
const STEPS = [
  { key: 'intro', gapDays: 0, label: 'First message' },
  { key: 'nudge', gapDays: 4, label: 'Follow-up 1 of 3 — a short nudge' },
  { key: 'switch', gapDays: 4, label: 'Follow-up 2 of 3 — try another way to reach them' },
  { key: 'final', gapDays: 7, label: 'Last follow-up' },
];
const PARK_DAYS = 90;
// Outbound activities that count as reaching out (calls that connected are conversations, not touches).
const TOUCH_OUTCOMES = ['sent', 'email_sent', 'no_answer', 'voicemail'];
const DAY = 86400000;

/** Outbound touches since their last real reply (out-of-office replies don't count). */
async function touchesSinceReply(opportunityId, { transaction } = {}) {
  const lastReply = await OutreachActivity.findOne({
    where: { opportunityId, direction: 'inbound', [Op.or]: [{ intent: null }, { intent: { [Op.ne]: 'out_of_office' } }] },
    order: [['occurredAt', 'DESC']],
    attributes: ['occurredAt'],
    transaction,
  });
  const touches = await OutreachActivity.findAll({
    where: {
      opportunityId,
      direction: 'outbound',
      outcome: TOUCH_OUTCOMES,
      [Op.or]: [{ status: null }, { status: { [Op.notIn]: ['failed', 'undelivered', 'bounced', 'sending'] } }],
      ...(lastReply ? { occurredAt: { [Op.gt]: lastReply.occurredAt } } : {}),
    },
    order: [['occurredAt', 'ASC']],
    attributes: ['id', 'channel', 'subject', 'body', 'note', 'occurredAt', 'providerThreadId', 'toAddress'],
    transaction,
  });
  return { count: touches.length, touches, repliedBefore: Boolean(lastReply) };
}

/** The step that comes after `count` touches, or null when the sequence is finished. */
function stepAfter(count) {
  if (count < 1) return { index: 0, ...STEPS[0] };
  return count < STEPS.length ? { index: count, ...STEPS[count] } : null;
}

/**
 * Schedules the next step after an outbound touch. Call it inside the same
 * transaction that recorded the touch, and only when the person didn't pick
 * a follow-up date themselves.
 */
async function afterTouch(ctx, opportunity, { transaction } = {}) {
  if (opportunity.doNotContact || ['won', 'lost'].includes(opportunity.stage) || opportunity.replyNeededSince) return null;
  const { count, repliedBefore } = await touchesSinceReply(opportunity.id, { transaction });
  if (!count) return null;
  const next = stepAfter(count);
  if (next) {
    const at = new Date(Date.now() + next.gapDays * DAY);
    // Once they've written back, a later date already set (e.g. "get back to me in March") wins over the sequence.
    if (repliedBefore && opportunity.nextActionAt && new Date(opportunity.nextActionAt) > at) return { scheduled: 'kept', at: opportunity.nextActionAt };
    const note = repliedBefore && next.key === 'nudge' ? 'Check in — no answer to your last message yet' : next.label;
    await opportunity.update({ nextActionAt: at, nextActionType: 'follow_up', nextActionNote: note }, { transaction });
    return { scheduled: next.key, inDays: next.gapDays };
  }
  // Four messages without an answer: park it and come back in three months.
  const workspace = require('./workspaceService');
  if (opportunity.stage !== 'nurture') {
    await workspace.applyStage(ctx, opportunity, 'nurture', { reason: 'cadence', closeReasonCode: 'no_response', transaction });
  }
  await opportunity.update({
    nextActionAt: new Date(Date.now() + PARK_DAYS * DAY), nextActionType: 'follow_up', nextActionNote: `No reply after ${count} messages — try again`,
  }, { transaction });
  return { scheduled: 'parked', inDays: PARK_DAYS };
}

/** Where a deal is in its sequence, for the follow-up screen and drafts. */
async function position(opportunityId) {
  const { count, touches, repliedBefore } = await touchesSinceReply(opportunityId);
  const next = stepAfter(count) || { index: STEPS.length, key: 'revisit', label: 'Try again after a long pause' };
  return {
    touches: count,
    step: next.key,
    label: repliedBefore && next.key === 'nudge' ? 'Check in — no answer to your last message yet' : next.label,
    repliedBefore,
    last: touches[touches.length - 1] || null,
    channelsUsed: [...new Set(touches.map((t) => t.channel))],
    firstEmail: touches.find((t) => t.channel === 'email' && t.subject) || null,
  };
}

module.exports = {
  STEPS, PARK_DAYS, TOUCH_OUTCOMES, touchesSinceReply, stepAfter, afterTouch, position,
};
