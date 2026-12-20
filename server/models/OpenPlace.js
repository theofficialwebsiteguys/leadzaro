const { DataTypes } = require('sequelize');

// A business from the free Overture Maps list that has a social page or an
// email (ADR 0023). Public reference data shared by every workspace, loaded
// by map square and safe to empty at any time. Written by openPlacesLoader.
module.exports = (sequelize) => sequelize.define('OpenPlace', {
  tile: { type: DataTypes.STRING(16), primaryKey: true },
  id: { type: DataTypes.UUID, primaryKey: true },
  name: { type: DataTypes.STRING(255), allowNull: false },
  nameKey: { type: DataTypes.STRING(255), allowNull: true },
  phones: { type: DataTypes.ARRAY(DataTypes.TEXT), allowNull: true },
  locality: { type: DataTypes.STRING(120), allowNull: true },
  region: { type: DataTypes.STRING(16), allowNull: true },
  lat: { type: DataTypes.DOUBLE, allowNull: false },
  lng: { type: DataTypes.DOUBLE, allowNull: false },
  websites: { type: DataTypes.ARRAY(DataTypes.TEXT), allowNull: true },
  socials: { type: DataTypes.ARRAY(DataTypes.TEXT), allowNull: true },
  emails: { type: DataTypes.ARRAY(DataTypes.TEXT), allowNull: true },
  confidence: { type: DataTypes.REAL, allowNull: true },
}, { timestamps: false });
