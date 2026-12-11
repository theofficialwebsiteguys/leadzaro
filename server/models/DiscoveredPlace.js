const { DataTypes } = require('sequelize');

const STATUSES = ['seen', 'saved', 'dismissed'];

// A Google listing this workspace has already seen (V2, ADR 0019). Only the
// place id and our own status are kept, as Google's terms allow, so a
// search can hide businesses already reviewed and nobody pays twice to look
// at the same ones.
module.exports = (sequelize) => {
  const DiscoveredPlace = sequelize.define('DiscoveredPlace', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    agencyOrganizationId: { type: DataTypes.UUID, allowNull: false },
    googlePlaceId: { type: DataTypes.STRING(255), allowNull: false },
    status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'seen', validate: { isIn: [STATUSES] } },
    organizationId: { type: DataTypes.UUID, allowNull: true },
    savedSearchId: { type: DataTypes.UUID, allowNull: true },
    firstSeenAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    lastSeenAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    statusChangedByUserId: { type: DataTypes.UUID, allowNull: true },
  });

  DiscoveredPlace.STATUSES = STATUSES;
  return DiscoveredPlace;
};
