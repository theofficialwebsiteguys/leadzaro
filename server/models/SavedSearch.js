const { DataTypes } = require('sequelize');

// A discovery search worth repeating (V2, ADR 0019): the guided-search
// parameters, run again with "continue" to show only businesses not seen before.
module.exports = (sequelize) => {
  const SavedSearch = sequelize.define('SavedSearch', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    agencyOrganizationId: { type: DataTypes.UUID, allowNull: false },
    createdByUserId: { type: DataTypes.UUID, allowNull: true },
    name: { type: DataTypes.STRING(120), allowNull: false },
    params: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
    lastRunAt: { type: DataTypes.DATE, allowNull: true },
    runCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    deletedAt: { type: DataTypes.DATE, allowNull: true },
  });

  return SavedSearch;
};
