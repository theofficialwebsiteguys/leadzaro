'use strict';

const { QueryTypes } = require('sequelize');
const { sequelize } = require('../../models');

/**
 * The outreach funnel (V2 Phase 5, plan §11): businesses first contacted in
 * the period, and how many of them replied, showed interest and became
 * clients — by channel, industry, brand and the person who reached out —
 * with what the paid services (AI, search, verification) cost per reply and
 * per client. Counts are unique businesses (deals), not messages. Test deals
 * are left out.
 */

const PERIODS = [7, 30, 90, 365];
const POSITIVE = ['interested', 'pricing', 'examples', 'question'];
const DIMENSIONS = {
  channel: 'd.channel',
  industry: 'd.industry',
  brand: 'd.brand',
  person: 'd.person',
};

const DEALS = `
  WITH first_touch AS (
    SELECT a."opportunityId",
           MIN(a."occurredAt") AS at,
           (ARRAY_AGG(a.channel ORDER BY a."occurredAt"))[1] AS channel,
           (ARRAY_AGG(a."userId" ORDER BY a."occurredAt"))[1] AS "userId"
    FROM "OutreachActivities" a
    WHERE a."organizationId" = :agency AND a.direction = 'outbound' AND a."opportunityId" IS NOT NULL
      AND COALESCE(a.status, '') NOT IN ('failed', 'sending')
    GROUP BY a."opportunityId"
    HAVING MIN(a."occurredAt") >= :since
  ),
  deals AS (
    SELECT o.id,
           COALESCE(ft.channel, 'other') AS channel,
           COALESCE(NULLIF(TRIM(org.category), ''), 'Not set') AS industry,
           COALESCE(b.name, 'No brand') AS brand,
           COALESCE(u.name, 'Unknown') AS person,
           EXISTS (SELECT 1 FROM "OutreachActivities" r WHERE r."opportunityId" = o.id AND r.direction = 'inbound'
                   AND COALESCE(r.intent, '') <> 'out_of_office') AS replied,
           (EXISTS (SELECT 1 FROM "OutreachActivities" r WHERE r."opportunityId" = o.id AND r.direction = 'inbound' AND r.intent IN (:positive))
             OR o."interestLevel" IN ('warm', 'hot') OR o.stage IN ('proposal', 'awaiting_payment', 'won')) AS interested,
           o.stage = 'won' AS won
    FROM first_touch ft
    JOIN "Opportunities" o ON o.id = ft."opportunityId"
    JOIN "Organizations" org ON org.id = o."organizationId"
    LEFT JOIN "Brands" b ON b.id = o."brandId"
    LEFT JOIN "Users" u ON u.id = ft."userId"
    WHERE o."agencyOrganizationId" = :agency AND o."deletedAt" IS NULL AND o."isTest" = false
  )`;

function rate(part, whole) {
  return whole ? Math.round((part / whole) * 1000) / 10 : null;
}

function row(r) {
  const contacted = Number(r.contacted) || 0;
  const replied = Number(r.replied) || 0;
  const interested = Number(r.interested) || 0;
  const won = Number(r.won) || 0;
  return {
    key: r.key ?? 'total',
    contacted,
    replied,
    interested,
    won,
    replyRate: rate(replied, contacted),
    interestRate: rate(interested, contacted),
    winRate: rate(won, contacted),
  };
}

async function funnel(ctx, query = {}) {
  const days = PERIODS.includes(Number(query.days)) ? Number(query.days) : 30;
  const since = new Date(Date.now() - days * 86400000);
  const replacements = { agency: ctx.agencyId, since, positive: POSITIVE };
  const select = (dim) => `${DEALS}
    SELECT ${dim ? `${dim} AS key,` : ''} COUNT(*) AS contacted, SUM(d.replied::int) AS replied, SUM(d.interested::int) AS interested, SUM(d.won::int) AS won
    FROM deals d ${dim ? `GROUP BY ${dim} ORDER BY COUNT(*) DESC LIMIT 25` : ''}`;

  const [totalRows, ...groups] = await Promise.all([
    sequelize.query(select(null), { replacements, type: QueryTypes.SELECT }),
    ...Object.values(DIMENSIONS).map((dim) => sequelize.query(select(dim), { replacements, type: QueryTypes.SELECT })),
  ]);
  const [messages] = await sequelize.query(`
    SELECT COUNT(*) AS sent FROM "OutreachActivities"
    WHERE "organizationId" = :agency AND direction = 'outbound' AND "occurredAt" >= :since AND COALESCE(status, '') NOT IN ('failed', 'sending')`,
  { replacements, type: QueryTypes.SELECT });
  const spend = await sequelize.query(`
    SELECT provider, SUM("costMicros") AS micros FROM "ApiUsageEvents"
    WHERE "agencyOrganizationId" = :agency AND "createdAt" >= :since GROUP BY provider ORDER BY SUM("costMicros") DESC`,
  { replacements, type: QueryTypes.SELECT });

  const total = row(totalRows[0] || {});
  const spendCents = spend.reduce((sum, s) => sum + Number(s.micros || 0), 0) / 10000;
  const per = (n) => (n ? Math.round((spendCents / n) * 100) / 100 : null);
  const out = { days, since, total, messagesSent: Number(messages?.sent) || 0 };
  Object.keys(DIMENSIONS).forEach((name, i) => { out[name] = groups[i].map(row); });
  out.costs = {
    totalCents: Math.round(spendCents * 100) / 100,
    byProvider: spend.map((s) => ({ provider: s.provider, cents: Math.round(Number(s.micros || 0) / 100) / 100 })),
    perContactedCents: per(total.contacted),
    perReplyCents: per(total.replied),
    perClientCents: per(total.won),
  };
  return out;
}

module.exports = { funnel, PERIODS };
