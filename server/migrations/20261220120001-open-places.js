'use strict';

/**
 * Public business list (Leadzaro V2, ADR 0023).
 *
 *  - OpenPlaces: businesses from the free Overture Maps list that have a
 *    social page or an email, used to fill in what a business's own website
 *    doesn't show. Public reference data, the same for every workspace.
 *  - OpenPlaceAreas: which map squares (a quarter degree each) are loaded,
 *    from which monthly release, and when they were last needed.
 *
 * Both can be emptied at any time: squares load again when next needed.
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    const t = await queryInterface.sequelize.transaction();
    try {
      await queryInterface.createTable('OpenPlaceAreas', {
        tile: { type: Sequelize.STRING(16), primaryKey: true },
        release: { type: Sequelize.STRING(24), allowNull: true },
        status: { type: Sequelize.STRING(12), allowNull: false, defaultValue: 'ready' },
        rowCount: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
        error: { type: Sequelize.STRING(300), allowNull: true },
        loadedAt: { type: Sequelize.DATE, allowNull: true },
        attemptedAt: { type: Sequelize.DATE, allowNull: true },
        lastUsedAt: { type: Sequelize.DATE, allowNull: true },
      }, { transaction: t });

      await queryInterface.createTable('OpenPlaces', {
        tile: { type: Sequelize.STRING(16), primaryKey: true },
        id: { type: Sequelize.UUID, primaryKey: true },
        name: { type: Sequelize.STRING(255), allowNull: false },
        nameKey: { type: Sequelize.STRING(255), allowNull: true },
        phones: { type: Sequelize.ARRAY(Sequelize.TEXT), allowNull: true },
        locality: { type: Sequelize.STRING(120), allowNull: true },
        region: { type: Sequelize.STRING(16), allowNull: true },
        lat: { type: Sequelize.DOUBLE, allowNull: false },
        lng: { type: Sequelize.DOUBLE, allowNull: false },
        websites: { type: Sequelize.ARRAY(Sequelize.TEXT), allowNull: true },
        socials: { type: Sequelize.ARRAY(Sequelize.TEXT), allowNull: true },
        emails: { type: Sequelize.ARRAY(Sequelize.TEXT), allowNull: true },
        confidence: { type: Sequelize.REAL, allowNull: true },
      }, { transaction: t });
      await queryInterface.addIndex('OpenPlaces', ['phones'], { name: 'open_places_phones_idx', using: 'GIN', transaction: t });
      await queryInterface.addIndex('OpenPlaces', ['lat', 'lng'], { name: 'open_places_position_idx', transaction: t });
      await queryInterface.addIndex('OpenPlaces', ['nameKey'], { name: 'open_places_name_idx', transaction: t });
      await t.commit();
    } catch (err) {
      await t.rollback();
      throw err;
    }
  },

  async down(queryInterface) {
    await queryInterface.dropTable('OpenPlaces');
    await queryInterface.dropTable('OpenPlaceAreas');
  },
};
