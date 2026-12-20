const { DataTypes } = require('sequelize');

// One map square of the public business list (ADR 0023): which monthly
// release it was loaded from and when research last needed it.
module.exports = (sequelize) => sequelize.define('OpenPlaceArea', {
  tile: { type: DataTypes.STRING(16), primaryKey: true },
  release: { type: DataTypes.STRING(24), allowNull: true },
  status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'ready', validate: { isIn: [['ready', 'failed']] } },
  rowCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  error: { type: DataTypes.STRING(300), allowNull: true },
  loadedAt: { type: DataTypes.DATE, allowNull: true },
  attemptedAt: { type: DataTypes.DATE, allowNull: true },
  lastUsedAt: { type: DataTypes.DATE, allowNull: true },
}, { timestamps: false });
