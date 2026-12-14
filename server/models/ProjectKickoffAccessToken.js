const { DataTypes } = require('sequelize');

const PURPOSES = ['intake', 'email', 'recovery'];

// A client's access to their own kickoff (ADR 0018). Only the SHA-256 hash
// is stored; the raw token exists once, in the link or browser it was
// issued to. Each issued link is its own row, so emailing a new link never
// signs out the browser that started the kickoff.
module.exports = (sequelize) => {
  const ProjectKickoffAccessToken = sequelize.define('ProjectKickoffAccessToken', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    kickoffId: { type: DataTypes.UUID, allowNull: false },
    tokenHash: { type: DataTypes.STRING(64), allowNull: false, unique: true },
    purpose: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [PURPOSES] } },
    expiresAt: { type: DataTypes.DATE, allowNull: false },
    lastUsedAt: { type: DataTypes.DATE, allowNull: true },
    revokedAt: { type: DataTypes.DATE, allowNull: true },
  });

  ProjectKickoffAccessToken.PURPOSES = PURPOSES;

  ProjectKickoffAccessToken.associate = (models) => {
    ProjectKickoffAccessToken.belongsTo(models.ProjectKickoff, { foreignKey: 'kickoffId', as: 'kickoff' });
  };

  return ProjectKickoffAccessToken;
};
