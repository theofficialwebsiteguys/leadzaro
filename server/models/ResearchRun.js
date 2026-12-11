const { DataTypes } = require('sequelize');

const STATUSES = ['queued', 'running', 'done', 'partial', 'failed', 'skipped'];

// One automated research run for a business (V2, ADR 0019): each step's
// status, what it found and what it cost, so progress shows while it runs
// and nobody pays twice for the same work.
module.exports = (sequelize) => {
  const ResearchRun = sequelize.define('ResearchRun', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    agencyOrganizationId: { type: DataTypes.UUID, allowNull: false },
    organizationId: { type: DataTypes.UUID, allowNull: false },
    trigger: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'auto' },
    status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'queued', validate: { isIn: [STATUSES] } },
    steps: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
    outcome: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
    summary: { type: DataTypes.TEXT, allowNull: true },
    costMicros: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    error: { type: DataTypes.TEXT, allowNull: true },
    startedByUserId: { type: DataTypes.UUID, allowNull: true },
    startedAt: { type: DataTypes.DATE, allowNull: true },
    finishedAt: { type: DataTypes.DATE, allowNull: true },
  });

  ResearchRun.STATUSES = STATUSES;

  ResearchRun.associate = (models) => {
    ResearchRun.belongsTo(models.Organization, { foreignKey: 'organizationId', as: 'organization' });
  };

  return ResearchRun;
};
