const { DataTypes } = require('sequelize');

const KINDS = ['email', 'domain', 'phone', 'business'];
const SOURCES = ['reply', 'bounce', 'sms', 'manual'];

// Never contact again (V2 Phase 4): an address, a whole domain, a phone or a
// business, with why (opted out, bounced, asked by hand). Values are stored
// lower-case; sending checks this list before anything goes out.
module.exports = (sequelize) => {
  const SuppressionEntry = sequelize.define('SuppressionEntry', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    agencyOrganizationId: { type: DataTypes.UUID, allowNull: false },
    kind: { type: DataTypes.STRING(12), allowNull: false, validate: { isIn: [KINDS] } },
    value: { type: DataTypes.STRING(255), allowNull: false },
    reason: { type: DataTypes.STRING(300), allowNull: true },
    source: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'manual', validate: { isIn: [SOURCES] } },
    organizationId: { type: DataTypes.UUID, allowNull: true },
    createdByUserId: { type: DataTypes.UUID, allowNull: true },
  }, { tableName: 'SuppressionEntries' });

  SuppressionEntry.KINDS = KINDS;
  SuppressionEntry.SOURCES = SOURCES;
  return SuppressionEntry;
};
