const { DataTypes } = require('sequelize');

// The cost ledger for paid APIs (V2, ADR 0019). Costs are estimates in
// micro-dollars (1,000,000 = $1), written before each call is made, so
// budgets hold even when a call fails.
module.exports = (sequelize) => {
  const ApiUsageEvent = sequelize.define('ApiUsageEvent', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    agencyOrganizationId: { type: DataTypes.UUID, allowNull: false },
    provider: { type: DataTypes.STRING(30), allowNull: false },
    operation: { type: DataTypes.STRING(60), allowNull: false },
    units: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
    costMicros: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    organizationId: { type: DataTypes.UUID, allowNull: true },
    researchRunId: { type: DataTypes.UUID, allowNull: true },
    userId: { type: DataTypes.UUID, allowNull: true },
    metadata: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
  }, { updatedAt: false });

  return ApiUsageEvent;
};
