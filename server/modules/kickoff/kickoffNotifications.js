'use strict';

const { Opportunity } = require('../../models');
const { env } = require('../../core/config/env');
const { getEmailAdapter } = require('../../core/notifications/emailAdapter');
const { notify } = require('../../core/notifications/notificationService');
const { membersWith } = require('../sales/teamMembers');
const { formatMoney } = require('../sales/salesCommon');
const { outstandingItems, summaryLines } = require('./kickoffIntake');

/**
 * Kickoff emails and team notifications (ADR 0018).
 *
 * Client email goes through the configured email adapter: logged to the
 * console in development, sent by SMTP only when EMAIL_PROVIDER=smtp.
 * SALES_EMAIL_TEST_REDIRECT (ADR 0014) applies here too, so a test
 * environment never emails a real customer. The team is notified through
 * Leadzaro's own notifications — recipients are the agency members holding
 * the approval permission plus the lead's salesperson; no address is
 * hard-coded or guessed.
 */

const BRAND = 'The Official Website Guys';

function siteLink(path) {
  return `${env.KICKOFF_SITE_URL}${path}`;
}

async function sendToClient({ to, subject, text }) {
  const redirect = env.SALES_EMAIL_TEST_REDIRECT;
  const address = env.SALES_EMAIL_FROM || env.EMAIL_FROM_ADDRESS;
  return getEmailAdapter().send({
    to: redirect || to,
    subject: redirect ? `[TEST — would go to ${to}] ${subject}` : subject,
    text,
    from: `"${BRAND}" <${address}>`,
    replyTo: env.SALES_EMAIL_FROM || undefined,
  });
}

function bullet(items) {
  return items.map((item) => `  • ${item}`).join('\n');
}

/** "Payment received" email with a fresh access link; `accessLink` is minted by the caller. */
async function sendClientConfirmation({
  kickoff, assets, payment, accessLink, accessExpiresAt,
}) {
  const { answers } = kickoff;
  const outstanding = outstandingItems(answers, assets);
  const help = outstanding.filter((i) => i.kind === 'help').map((i) => i.label);
  const later = outstanding.filter((i) => i.kind !== 'help').map((i) => i.label);
  const firstName = String(answers.contact?.name || '').split(' ')[0] || 'there';
  const amount = payment ? formatMoney(payment.amountCents, payment.currency) : null;

  const sections = [
    `Hi ${firstName},`,
    'Thanks — your payment went through and your project details are saved. Your project is ready for our initial review.',
    ['What we received:', bullet([
      `Business information for ${answers.business?.name}`,
      amount ? `Your first payment of ${amount}, which starts your monthly website subscription` : 'Your first payment, which starts your monthly website subscription',
      assets.length ? `Files: ${assets.map((a) => a.originalName).join(', ')}` : 'No files yet — that’s fine',
    ])].join('\n'),
  ];
  if (help.length) sections.push(['You asked for help with:', bullet(help)].join('\n'));
  if (later.length) sections.push(['Still to come (send whenever you’re ready):', bullet(later)].join('\n'));
  sections.push([
    'What happens next:',
    'We’ll review what you sent and begin initial work with what you’ve provided. Jared or Matt will contact you to confirm the direction, set up how you’d like to stay in touch, arrange any check-ins, and go over anything still needed.',
    'You don’t need every photo, paragraph or decision ready — we’ll work through it with you.',
  ].join('\n'));
  sections.push([
    'Add files or details any time with your secure link:',
    accessLink,
    `(This link is just for you and expires ${accessExpiresAt.toDateString()}. If it stops working, you can request a new one on the same page.)`,
  ].join('\n'));
  sections.push('Questions? Just reply to this email.');
  sections.push(BRAND);

  return sendToClient({
    to: answers.contact.email,
    subject: `We received your project details — ${BRAND}`,
    text: sections.join('\n\n'),
  });
}

/** A new access link, requested from the page when the old one was lost or expired. */
async function sendAccessLink({ kickoff, accessLink, accessExpiresAt }) {
  const firstName = String(kickoff.answers.contact?.name || '').split(' ')[0] || 'there';
  const text = [
    `Hi ${firstName},`,
    `Here’s a new secure link to your project details for ${kickoff.answers.business?.name}:`,
    accessLink,
    `It expires ${accessExpiresAt.toDateString()}. If you didn’t ask for this, you can ignore this email — nothing changes unless the link is opened.`,
    BRAND,
  ].join('\n\n');
  return sendToClient({ to: kickoff.answers.contact.email, subject: `Your project link — ${BRAND}`, text });
}

/** In-app (and, per each person's settings, email) notice to the team once payment is confirmed. */
async function notifyTeamOfPaidKickoff({ kickoff, assets, autoSubmitted }) {
  const opportunity = kickoff.opportunityId ? await Opportunity.findByPk(kickoff.opportunityId) : null;
  const approvers = await membersWith(kickoff.agencyOrganizationId, 'sales.approve_close');
  const recipients = new Set([
    ...approvers.map((m) => m.id),
    opportunity?.assignedToUserId,
    kickoff.invitedByUserId,
  ].filter(Boolean));
  const link = opportunity ? `/app/work/${opportunity.id}` : null;
  const body = [
    'Payment confirmed through the online project kickoff. Status: Ready for TWG’s initial review.',
    autoSubmitted ? 'No salesperson was assigned, so the sale was submitted for closing approval automatically (Team work → Approvals).' : null,
    '',
    ...summaryLines(kickoff.answers, assets),
    link ? `\nOpen the lead in Leadzaro: ${env.APP_BASE_URL.replace(/\/$/, '')}${link}` : null,
  ].filter((line) => line !== null).join('\n');

  for (const userId of recipients) {
    // eslint-disable-next-line no-await-in-loop
    await notify({
      userId,
      organizationId: kickoff.agencyOrganizationId,
      type: 'kickoff.paid',
      title: `Project kickoff paid — ${kickoff.answers.business?.name || 'new client'}`,
      body,
      data: { opportunityId: opportunity?.id || null, kickoffId: kickoff.id, link },
    }).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`[kickoff] notifying ${userId} failed:`, err.message);
    });
  }
  return recipients.size;
}

module.exports = {
  sendClientConfirmation, sendAccessLink, notifyTeamOfPaidKickoff, siteLink,
};
