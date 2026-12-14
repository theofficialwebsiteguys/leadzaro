const { DataTypes } = require('sequelize');

const KINDS = ['logo', 'photo', 'content', 'other'];
const STATUSES = ['stored', 'removed'];

// A file the client uploaded during or after their kickoff (ADR 0018). The
// row is written only after storage accepted the bytes, so a listed file
// was really received; a removed file keeps its row for the record.
module.exports = (sequelize) => {
  const ProjectKickoffAsset = sequelize.define('ProjectKickoffAsset', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    kickoffId: { type: DataTypes.UUID, allowNull: false },
    agencyOrganizationId: { type: DataTypes.UUID, allowNull: false },
    kind: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [KINDS] } },
    status: {
      type: DataTypes.STRING(20), allowNull: false, defaultValue: 'stored', validate: { isIn: [STATUSES] },
    },
    storageKey: { type: DataTypes.STRING(500), allowNull: false },
    originalName: { type: DataTypes.STRING(255), allowNull: false },
    mimeType: { type: DataTypes.STRING(100), allowNull: false },
    sizeBytes: { type: DataTypes.INTEGER, allowNull: false },
    removedAt: { type: DataTypes.DATE, allowNull: true },
  });

  ProjectKickoffAsset.KINDS = KINDS;
  ProjectKickoffAsset.STATUSES = STATUSES;

  ProjectKickoffAsset.associate = (models) => {
    ProjectKickoffAsset.belongsTo(models.ProjectKickoff, { foreignKey: 'kickoffId', as: 'kickoff' });
  };

  return ProjectKickoffAsset;
};
