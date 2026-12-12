'use strict';

/**
 * Phase 2 gate (Leadzaro V2, ADR 0019): drafts the same businesses with two
 * models and writes them side by side for a person to judge.
 *
 *   node server/scripts/draftReview.js --yes [--limit 20] [--models claude-sonnet-5-5,claude-opus-5-5]
 *
 * Needs ANTHROPIC_API_KEY. Costs roughly $0.02 (Sonnet) + $0.04 (Opus) per
 * business, recorded in the usage ledger against the agency's AI budget.
 * Nothing is sent to anyone, and each lead's saved draft is put back as it was.
 * Output: tmp/draft-review/review-<timestamp>.md
 */
const fs = require('fs');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('Set ANTHROPIC_API_KEY in .env first.');
  if (!args.includes('--yes')) throw new Error('This spends a little on the AI budget (about $0.06 per business). Re-run with --yes.');
  const limit = Math.min(50, Number(opt('limit', 20)) || 20);
  const models = String(opt('models', 'claude-sonnet-5-5,claude-opus-5-5')).split(',').map((m) => m.trim()).filter(Boolean);

  // eslint-disable-next-line global-require
  const { sequelize, Organization, Opportunity, Finding, User } = require('../models');
  // eslint-disable-next-line global-require
  const aiDraft = require('../modules/sales/aiDraftService');

  const agency = await Organization.findOne({ where: { type: 'agency' }, order: [['createdAt', 'ASC']] });
  const user = await User.findOne({ order: [['createdAt', 'ASC']] });
  const ctx = {
    agencyId: agency.id, agencyName: agency.name, userId: user.id, can: () => true, authContext: { organization: agency }, req: null,
  };
  // Businesses with at least one open opportunity, strongest first.
  const rows = await Finding.findAll({
    where: { agencyOrganizationId: agency.id, status: ['suggested', 'confirmed'] }, attributes: ['organizationId'], group: ['organizationId'], limit: limit * 3, raw: true,
  });
  const opportunities = [];
  for (const r of rows) {
    // eslint-disable-next-line no-await-in-loop
    const opp = await Opportunity.findOne({ where: { organizationId: r.organizationId, agencyOrganizationId: agency.id, deletedAt: null, doNotContact: false } });
    if (opp) opportunities.push(opp);
    if (opportunities.length >= limit) break;
  }
  if (!opportunities.length) throw new Error('No businesses with opportunities yet. Run research on some leads first.');

  const lines = [`# Draft review — ${new Date().toISOString()}`, '', `Models: ${models.join(' vs ')}. For each business, pick the draft you would rather send, and note anything untrue.`, ''];
  let n = 0;
  for (const opp of opportunities) {
    n += 1;
    // eslint-disable-next-line no-await-in-loop
    const org = await Organization.findByPk(opp.organizationId);
    const saved = opp.drafts;
    lines.push(`## ${n}. ${org.name}${org.category ? ` — ${org.category}` : ''}${org.city ? `, ${org.city}` : ''}`, '');
    for (const model of models) {
      process.env.AI_DRAFT_MODEL = model;
      try {
        // eslint-disable-next-line no-await-in-loop
        const d = await aiDraft.draft(ctx, opp.id, { regenerate: true });
        lines.push(`### ${model}${d.origin !== 'ai' ? ' (FELL BACK TO TEMPLATE)' : ''}`, '', `**Subject:** ${d.subject}`, '', '```', d.body, '```');
        if (d.channels?.facebook) lines.push('', `**Facebook:** ${d.channels.facebook}`);
        if (d.channels?.instagram) lines.push('', `**Instagram:** ${d.channels.instagram}`);
        if (d.channels?.contact_form) lines.push('', `**Contact form:** ${d.channels.contact_form}`);
        if (d.warnings.length) lines.push('', ...d.warnings.map((w) => `- ⚠ ${w}`));
        lines.push('');
      } catch (err) {
        lines.push(`### ${model}`, '', `Error: ${err.message}`, '');
      }
    }
    // eslint-disable-next-line no-await-in-loop
    await Opportunity.update({ drafts: saved || {} }, { where: { id: opp.id } });
    lines.push('Better: ☐ A ☐ B   Untrue claims: ', '');
    console.log(`${n}/${opportunities.length} ${org.name}`);
  }
  const dir = path.join(__dirname, '..', '..', 'tmp', 'draft-review');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `review-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
  fs.writeFileSync(file, lines.join('\n'));
  console.log(`Wrote ${file}`);
  await sequelize.close();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
