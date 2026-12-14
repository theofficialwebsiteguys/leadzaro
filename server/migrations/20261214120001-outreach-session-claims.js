'use strict';

/**
 * Leadzaro V2 Phase 3: outreach session claims (LEADZARO_V2_PLAN.md §4, §9).
 *
 * Opening a business in an outreach session claims it for a short time, so
 * two people working the queue never contact the same business. Claims run
 * out on their own; nothing else reads them.
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('Opportunities', 'claimedByUserId', {
      type: Sequelize.UUID, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL', onUpdate: 'CASCADE',
    });
    await queryInterface.addColumn('Opportunities', 'claimedUntil', { type: Sequelize.DATE, allowNull: true });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('Opportunities', 'claimedUntil');
    await queryInterface.removeColumn('Opportunities', 'claimedByUserId');
  },
};
