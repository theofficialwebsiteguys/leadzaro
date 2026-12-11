'use strict';

/**
 * Leadzaro V2 Phase 1: the research engine (ADR 0019, LEADZARO_V2_PLAN.md §5, §9).
 *
 *  - ContactPoints: every way to reach a business (email, phone, Facebook,
 *    Instagram, contact form, ...), each with where it was found, how sure we
 *    are and whether someone confirmed it. Organizations.email, facebookUrl
 *    and socialLinks stay, kept in sync from the primary contact points, so
 *    existing sending, clients and kickoff code keep working.
 *  - ResearchRuns: one row per research run, with per-step status and cost.
 *  - ApiUsageEvents: the cost ledger for paid APIs (budgets read it).
 *  - SavedSearches / DiscoveredPlaces: saved discovery searches and the
 *    Google place ids already seen. Only the place id and our own status are
 *    stored, as Google's terms allow.
 *
 * Backfill: existing emails, phones, Facebook pages and social links become
 * contact points, and place ids of saved leads become DiscoveredPlaces.
 * Nothing existing is changed or dropped.
 */

const id = (Sequelize) => ({ type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true });
const ref = (Sequelize, table, { allowNull = true, onDelete = 'SET NULL' } = {}) => ({
  type: Sequelize.UUID, allowNull, references: { model: table, key: 'id' }, onDelete, onUpdate: 'CASCADE',
});
const stamps = (Sequelize) => ({
  createdAt: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
  updatedAt: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
});

module.exports = {
  async up(queryInterface, Sequelize) {
    const t = await queryInterface.sequelize.transaction();
    try {
      await queryInterface.createTable('ResearchRuns', {
        id: id(Sequelize),
        agencyOrganizationId: ref(Sequelize, 'Organizations', { allowNull: false, onDelete: 'CASCADE' }),
        organizationId: ref(Sequelize, 'Organizations', { allowNull: false, onDelete: 'CASCADE' }),
        trigger: { type: Sequelize.STRING(20), allowNull: false, defaultValue: 'auto' },
        status: { type: Sequelize.STRING(12), allowNull: false, defaultValue: 'queued' },
        steps: { type: Sequelize.JSONB, allowNull: false, defaultValue: [] },
        outcome: { type: Sequelize.JSONB, allowNull: false, defaultValue: {} },
        summary: { type: Sequelize.TEXT, allowNull: true },
        costMicros: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
        error: { type: Sequelize.TEXT, allowNull: true },
        startedByUserId: ref(Sequelize, 'Users'),
        startedAt: { type: Sequelize.DATE, allowNull: true },
        finishedAt: { type: Sequelize.DATE, allowNull: true },
        ...stamps(Sequelize),
      }, { transaction: t });
      await queryInterface.addIndex('ResearchRuns', ['organizationId', 'createdAt'], { transaction: t });
      await queryInterface.addIndex('ResearchRuns', ['agencyOrganizationId', 'status'], { transaction: t });

      await queryInterface.createTable('ContactPoints', {
        id: id(Sequelize),
        agencyOrganizationId: ref(Sequelize, 'Organizations', { allowNull: false, onDelete: 'CASCADE' }),
        organizationId: ref(Sequelize, 'Organizations', { allowNull: false, onDelete: 'CASCADE' }),
        contactId: ref(Sequelize, 'Contacts'),
        kind: { type: Sequelize.STRING(20), allowNull: false },
        value: { type: Sequelize.STRING(500), allowNull: false },
        url: { type: Sequelize.STRING(1000), allowNull: true },
        label: { type: Sequelize.STRING(200), allowNull: true },
        source: { type: Sequelize.STRING(30), allowNull: false, defaultValue: 'manual' },
        sourceUrl: { type: Sequelize.STRING(1000), allowNull: true },
        evidence: { type: Sequelize.TEXT, allowNull: true },
        confidence: { type: Sequelize.STRING(12), allowNull: false, defaultValue: 'possible' },
        verification: { type: Sequelize.STRING(20), allowNull: false, defaultValue: 'unverified' },
        status: { type: Sequelize.STRING(12), allowNull: false, defaultValue: 'active' },
        isPrimary: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
        details: { type: Sequelize.JSONB, allowNull: false, defaultValue: {} },
        researchRunId: ref(Sequelize, 'ResearchRuns'),
        confirmedByUserId: ref(Sequelize, 'Users'),
        confirmedAt: { type: Sequelize.DATE, allowNull: true },
        discoveredAt: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
        lastSeenAt: { type: Sequelize.DATE, allowNull: true },
        ...stamps(Sequelize),
      }, { transaction: t });
      await queryInterface.addIndex('ContactPoints', ['organizationId', 'kind', 'value'], { unique: true, name: 'contact_points_business_kind_value', transaction: t });
      await queryInterface.addIndex('ContactPoints', ['agencyOrganizationId', 'kind', 'value'], { name: 'contact_points_agency_kind_value', transaction: t });

      await queryInterface.createTable('ApiUsageEvents', {
        id: id(Sequelize),
        agencyOrganizationId: ref(Sequelize, 'Organizations', { allowNull: false, onDelete: 'CASCADE' }),
        provider: { type: Sequelize.STRING(30), allowNull: false },
        operation: { type: Sequelize.STRING(60), allowNull: false },
        units: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 1 },
        costMicros: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
        organizationId: ref(Sequelize, 'Organizations'),
        // Groups one business's spend for the per-business budget; also set for checks on
        // search results that have no saved run yet, so it is not a foreign key.
        researchRunId: { type: Sequelize.UUID, allowNull: true },
        userId: ref(Sequelize, 'Users'),
        metadata: { type: Sequelize.JSONB, allowNull: false, defaultValue: {} },
        createdAt: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
      }, { transaction: t });
      await queryInterface.addIndex('ApiUsageEvents', ['agencyOrganizationId', 'provider', 'createdAt'], { transaction: t });

      await queryInterface.createTable('SavedSearches', {
        id: id(Sequelize),
        agencyOrganizationId: ref(Sequelize, 'Organizations', { allowNull: false, onDelete: 'CASCADE' }),
        createdByUserId: ref(Sequelize, 'Users'),
        name: { type: Sequelize.STRING(120), allowNull: false },
        params: { type: Sequelize.JSONB, allowNull: false, defaultValue: {} },
        lastRunAt: { type: Sequelize.DATE, allowNull: true },
        runCount: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
        deletedAt: { type: Sequelize.DATE, allowNull: true },
        ...stamps(Sequelize),
      }, { transaction: t });
      await queryInterface.addIndex('SavedSearches', ['agencyOrganizationId'], { transaction: t });

      await queryInterface.createTable('DiscoveredPlaces', {
        id: id(Sequelize),
        agencyOrganizationId: ref(Sequelize, 'Organizations', { allowNull: false, onDelete: 'CASCADE' }),
        googlePlaceId: { type: Sequelize.STRING(255), allowNull: false },
        status: { type: Sequelize.STRING(16), allowNull: false, defaultValue: 'seen' },
        organizationId: ref(Sequelize, 'Organizations'),
        savedSearchId: ref(Sequelize, 'SavedSearches'),
        firstSeenAt: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
        lastSeenAt: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
        statusChangedByUserId: ref(Sequelize, 'Users'),
        ...stamps(Sequelize),
      }, { transaction: t });
      await queryInterface.addIndex('DiscoveredPlaces', ['agencyOrganizationId', 'googlePlaceId'], { unique: true, name: 'discovered_places_agency_place', transaction: t });

      // ---- backfill contact points (businesses managed by an agency only)
      const q = (sql) => queryInterface.sequelize.query(sql, { transaction: t });
      await q(`
        INSERT INTO "ContactPoints" (id, "agencyOrganizationId", "organizationId", kind, value, source, "sourceUrl", confidence, "isPrimary", details, "discoveredAt", "createdAt", "updatedAt")
        SELECT gen_random_uuid(), o."managingAgencyOrganizationId", o.id, 'email', lower(trim(o.email)),
          CASE WHEN o."detailsSource"->>'email' IN ('manual','verified') THEN 'manual' WHEN o."detailsSource"->>'email' = 'discovered' THEN 'website' ELSE 'legacy' END,
          NULLIF(COALESCE(o."emailSources"->lower(trim(o.email))->>'url', o."emailDiscovery"->>'emailSourceUrl'), ''),
          CASE WHEN o."detailsSource"->>'email' IN ('manual','verified') THEN 'confirmed' ELSE 'likely' END,
          true, jsonb_build_object('backfilled', true), o."createdAt", NOW(), NOW()
        FROM "Organizations" o
        WHERE o."managingAgencyOrganizationId" IS NOT NULL AND o.email IS NOT NULL AND trim(o.email) <> ''
        ON CONFLICT DO NOTHING`);
      await q(`
        INSERT INTO "ContactPoints" (id, "agencyOrganizationId", "organizationId", kind, value, url, source, confidence, "isPrimary", details, "discoveredAt", "createdAt", "updatedAt")
        SELECT gen_random_uuid(), o."managingAgencyOrganizationId", o.id, 'facebook', lower(o."facebookUrl"), o."facebookUrl",
          CASE WHEN o."detailsSource"->>'facebook' = 'manual' THEN 'manual' WHEN o."detailsSource"->>'facebook' IN ('linked_from_website','google_listing') THEN 'website' ELSE 'legacy' END,
          CASE WHEN o."detailsSource"->>'facebook' IN ('manual','linked_from_website','google_listing') THEN 'confirmed' ELSE 'likely' END,
          true, jsonb_build_object('backfilled', true), o."createdAt", NOW(), NOW()
        FROM "Organizations" o
        WHERE o."managingAgencyOrganizationId" IS NOT NULL AND o."facebookUrl" IS NOT NULL AND o."facebookUrl" <> ''
        ON CONFLICT DO NOTHING`);
      await q(`
        INSERT INTO "ContactPoints" (id, "agencyOrganizationId", "organizationId", kind, value, url, source, confidence, "isPrimary", details, "discoveredAt", "createdAt", "updatedAt")
        SELECT gen_random_uuid(), o."managingAgencyOrganizationId", o.id,
          CASE WHEN s->>'platform' IN ('facebook','instagram','tiktok','youtube','linkedin','x','yelp') THEN s->>'platform' WHEN s->>'platform' = 'twitter' THEN 'x' ELSE 'other' END,
          lower(s->>'url'), s->>'url', 'manual', 'confirmed', false, jsonb_build_object('backfilled', true), o."createdAt", NOW(), NOW()
        FROM "Organizations" o, jsonb_array_elements(COALESCE(o."socialLinks", '[]'::jsonb)) s
        WHERE o."managingAgencyOrganizationId" IS NOT NULL AND jsonb_typeof(o."socialLinks") = 'array' AND COALESCE(s->>'url','') <> ''
        ON CONFLICT DO NOTHING`);
      await q(`
        INSERT INTO "ContactPoints" (id, "agencyOrganizationId", "organizationId", kind, value, source, confidence, "isPrimary", details, "discoveredAt", "createdAt", "updatedAt")
        SELECT gen_random_uuid(), o."managingAgencyOrganizationId", o.id, 'phone', regexp_replace(o.phone, '[^0-9+]', '', 'g'), 'legacy', 'likely', true,
          jsonb_build_object('backfilled', true, 'display', o.phone), o."createdAt", NOW(), NOW()
        FROM "Organizations" o
        WHERE o."managingAgencyOrganizationId" IS NOT NULL AND o.phone IS NOT NULL AND length(regexp_replace(o.phone, '[^0-9]', '', 'g')) >= 7
        ON CONFLICT DO NOTHING`);
      // Instagram/other primaries: the first link of each kind.
      await q(`
        UPDATE "ContactPoints" c SET "isPrimary" = true
        WHERE c.kind NOT IN ('email','facebook','phone') AND c.id = (
          SELECT c2.id FROM "ContactPoints" c2 WHERE c2."organizationId" = c."organizationId" AND c2.kind = c.kind ORDER BY c2."createdAt", c2.id LIMIT 1)`);

      // ---- backfill discovered places from leads saved into the pipeline
      await q(`
        INSERT INTO "DiscoveredPlaces" (id, "agencyOrganizationId", "googlePlaceId", status, "organizationId", "firstSeenAt", "lastSeenAt", "createdAt", "updatedAt")
        SELECT DISTINCT ON (op."agencyOrganizationId", l."googlePlaceId")
          gen_random_uuid(), op."agencyOrganizationId", l."googlePlaceId", 'saved', op."organizationId", op."createdAt", op."createdAt", NOW(), NOW()
        FROM "Opportunities" op JOIN "Leads" l ON l.id = op."sourceLeadId"
        WHERE l."googlePlaceId" IS NOT NULL AND l."googlePlaceId" <> ''
        ORDER BY op."agencyOrganizationId", l."googlePlaceId", op."createdAt"
        ON CONFLICT DO NOTHING`);

      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },

  async down(queryInterface) {
    const t = await queryInterface.sequelize.transaction();
    try {
      await queryInterface.dropTable('DiscoveredPlaces', { transaction: t });
      await queryInterface.dropTable('SavedSearches', { transaction: t });
      await queryInterface.dropTable('ApiUsageEvents', { transaction: t });
      await queryInterface.dropTable('ContactPoints', { transaction: t });
      await queryInterface.dropTable('ResearchRuns', { transaction: t });
      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },
};
