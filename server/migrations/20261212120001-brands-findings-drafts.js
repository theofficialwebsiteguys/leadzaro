'use strict';

/**
 * Leadzaro V2 Phase 2: brands, opportunity findings and AI drafts
 * (ADR 0019, LEADZARO_V2_PLAN.md §6, §7, §9).
 *
 *  - Brands: who the outreach is from (e.g. The Official Website Guys,
 *    CannaOS): services and prices, voice, signature, allowed senders and
 *    approved example messages. A deal belongs to one brand, so drafts and
 *    prices only ever come from that brand.
 *  - Findings: the "opportunities" seen at a business (no website, not
 *    mobile-friendly, no online booking, ...), each with its evidence, how
 *    sure we are, where it came from (automatic check, AI, employee) and
 *    whether a person confirmed or dismissed it.
 *  - Opportunities.brandId and Opportunities.drafts (per-channel drafts with
 *    a hash of what they were written from).
 *
 * Backfill: each agency gets one default brand, named after the agency, with
 * the services from its Sales kit; existing deals are assigned to it.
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
const json = (Sequelize, value) => ({ type: Sequelize.JSONB, allowNull: false, defaultValue: value });

module.exports = {
  async up(queryInterface, Sequelize) {
    const t = await queryInterface.sequelize.transaction();
    try {
      await queryInterface.createTable('Brands', {
        id: id(Sequelize),
        agencyOrganizationId: ref(Sequelize, 'Organizations', { allowNull: false, onDelete: 'CASCADE' }),
        key: { type: Sequelize.STRING(40), allowNull: false },
        name: { type: Sequelize.STRING(150), allowNull: false },
        isDefault: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
        status: { type: Sequelize.STRING(12), allowNull: false, defaultValue: 'active' },
        website: { type: Sequelize.STRING(500), allowNull: true },
        description: { type: Sequelize.TEXT, allowNull: true },
        voice: { type: Sequelize.TEXT, allowNull: true },
        signature: { type: Sequelize.TEXT, allowNull: true },
        senders: json(Sequelize, []),
        services: json(Sequelize, []),
        targetIndustries: json(Sequelize, []),
        examples: json(Sequelize, []),
        ...stamps(Sequelize),
      }, { transaction: t });
      await queryInterface.addIndex('Brands', ['agencyOrganizationId', 'key'], { unique: true, name: 'brands_agency_key', transaction: t });

      await queryInterface.createTable('Findings', {
        id: id(Sequelize),
        agencyOrganizationId: ref(Sequelize, 'Organizations', { allowNull: false, onDelete: 'CASCADE' }),
        organizationId: ref(Sequelize, 'Organizations', { allowNull: false, onDelete: 'CASCADE' }),
        category: { type: Sequelize.STRING(40), allowNull: false },
        checkKey: { type: Sequelize.STRING(60), allowNull: true },
        observation: { type: Sequelize.TEXT, allowNull: false },
        evidence: json(Sequelize, {}),
        confidence: { type: Sequelize.STRING(12), allowNull: false, defaultValue: 'likely' },
        source: { type: Sequelize.STRING(12), allowNull: false, defaultValue: 'check' },
        suggestedService: { type: Sequelize.STRING(60), allowNull: true },
        benefit: { type: Sequelize.TEXT, allowNull: true },
        angle: { type: Sequelize.TEXT, allowNull: true },
        priority: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
        status: { type: Sequelize.STRING(12), allowNull: false, defaultValue: 'suggested' },
        researchRunId: { type: Sequelize.UUID, allowNull: true },
        createdByUserId: ref(Sequelize, 'Users'),
        statusChangedByUserId: ref(Sequelize, 'Users'),
        statusChangedAt: { type: Sequelize.DATE, allowNull: true },
        ...stamps(Sequelize),
      }, { transaction: t });
      await queryInterface.addIndex('Findings', ['organizationId', 'status'], { transaction: t });
      // One row per automatic check per business: a rerun refreshes it instead of adding another.
      await queryInterface.addIndex('Findings', ['organizationId', 'checkKey'], {
        unique: true, name: 'findings_business_check', where: { checkKey: { [Sequelize.Op.ne]: null } }, transaction: t,
      });

      await queryInterface.addColumn('Opportunities', 'brandId', ref(Sequelize, 'Brands'), { transaction: t });
      await queryInterface.addColumn('Opportunities', 'drafts', json(Sequelize, {}), { transaction: t });

      await queryInterface.sequelize.query(`
        INSERT INTO "Brands" (id, "agencyOrganizationId", key, name, "isDefault", status, services, "createdAt", "updatedAt")
        SELECT gen_random_uuid(), o.id, 'main', o.name, true, 'active',
               CASE WHEN jsonb_typeof(o.settings->'salesKit'->'services') = 'array' THEN o.settings->'salesKit'->'services' ELSE '[]'::jsonb END,
               now(), now()
        FROM "Organizations" o
        WHERE o.type = 'agency'
      `, { transaction: t });
      await queryInterface.sequelize.query(`
        UPDATE "Opportunities" op SET "brandId" = b.id
        FROM "Brands" b
        WHERE b."agencyOrganizationId" = op."agencyOrganizationId" AND b."isDefault" = true AND op."brandId" IS NULL
      `, { transaction: t });
      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },

  async down(queryInterface) {
    const t = await queryInterface.sequelize.transaction();
    try {
      await queryInterface.removeColumn('Opportunities', 'drafts', { transaction: t });
      await queryInterface.removeColumn('Opportunities', 'brandId', { transaction: t });
      await queryInterface.dropTable('Findings', { transaction: t });
      await queryInterface.dropTable('Brands', { transaction: t });
      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },
};
