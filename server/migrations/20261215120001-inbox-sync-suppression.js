'use strict';

/**
 * Leadzaro V2 Phase 4: inbox sync and suppression (LEADZARO_V2_PLAN.md §8, §9).
 *
 *  - OutreachActivities.providerThreadId: the Gmail thread of a sent email,
 *    so a reply in that thread is matched to the right business.
 *  - OutreachActivities.intent / intentDetail: what an incoming reply means
 *    (interested, pricing, not interested, out of office, …) with a short
 *    summary and the suggested next step.
 *  - UserMailboxConnections.gmailHistoryId / lastSyncedAt / lastSyncError:
 *    where reply sync left off in each mailbox.
 *  - SuppressionEntries: addresses, domains, phones or businesses that must
 *    never be contacted again (opt-out, bounce, by hand).
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    const t = await queryInterface.sequelize.transaction();
    try {
      await queryInterface.addColumn('OutreachActivities', 'providerThreadId', { type: Sequelize.STRING(100), allowNull: true }, { transaction: t });
      await queryInterface.addColumn('OutreachActivities', 'intent', { type: Sequelize.STRING(30), allowNull: true }, { transaction: t });
      await queryInterface.addColumn('OutreachActivities', 'intentDetail', { type: Sequelize.JSONB, allowNull: true }, { transaction: t });
      await queryInterface.addIndex('OutreachActivities', ['organizationId', 'providerThreadId'], { name: 'outreach_activities_thread', transaction: t });

      await queryInterface.addColumn('UserMailboxConnections', 'gmailHistoryId', { type: Sequelize.STRING(40), allowNull: true }, { transaction: t });
      await queryInterface.addColumn('UserMailboxConnections', 'lastSyncedAt', { type: Sequelize.DATE, allowNull: true }, { transaction: t });
      await queryInterface.addColumn('UserMailboxConnections', 'lastSyncError', { type: Sequelize.STRING(300), allowNull: true }, { transaction: t });

      await queryInterface.createTable('SuppressionEntries', {
        id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true },
        agencyOrganizationId: {
          type: Sequelize.UUID, allowNull: false, references: { model: 'Organizations', key: 'id' }, onDelete: 'CASCADE', onUpdate: 'CASCADE',
        },
        kind: { type: Sequelize.STRING(12), allowNull: false },
        value: { type: Sequelize.STRING(255), allowNull: false },
        reason: { type: Sequelize.STRING(300), allowNull: true },
        source: { type: Sequelize.STRING(20), allowNull: false, defaultValue: 'manual' },
        organizationId: {
          type: Sequelize.UUID, allowNull: true, references: { model: 'Organizations', key: 'id' }, onDelete: 'SET NULL', onUpdate: 'CASCADE',
        },
        createdByUserId: {
          type: Sequelize.UUID, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL', onUpdate: 'CASCADE',
        },
        createdAt: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
        updatedAt: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn('NOW') },
      }, { transaction: t });
      await queryInterface.addIndex('SuppressionEntries', ['agencyOrganizationId', 'kind', 'value'], { unique: true, name: 'suppression_entries_unique', transaction: t });
      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },

  async down(queryInterface) {
    const t = await queryInterface.sequelize.transaction();
    try {
      await queryInterface.dropTable('SuppressionEntries', { transaction: t });
      await queryInterface.removeColumn('UserMailboxConnections', 'lastSyncError', { transaction: t });
      await queryInterface.removeColumn('UserMailboxConnections', 'lastSyncedAt', { transaction: t });
      await queryInterface.removeColumn('UserMailboxConnections', 'gmailHistoryId', { transaction: t });
      await queryInterface.removeIndex('OutreachActivities', 'outreach_activities_thread', { transaction: t });
      await queryInterface.removeColumn('OutreachActivities', 'intentDetail', { transaction: t });
      await queryInterface.removeColumn('OutreachActivities', 'intent', { transaction: t });
      await queryInterface.removeColumn('OutreachActivities', 'providerThreadId', { transaction: t });
      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },
};
