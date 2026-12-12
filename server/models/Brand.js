const { DataTypes } = require('sequelize');

const STATUSES = ['active', 'inactive'];

// Who outreach is from (V2, ADR 0019): e.g. The Official Website Guys or
// CannaOS. Drafts, prices and senders for a deal come only from its brand.
//   services: [{ key, name, priceCents, billing: 'one_time'|'monthly'|..., description }]
//   senders:  email addresses (Gmail send-as) allowed to send for this brand
//   examples: approved messages [{ channel, category, text }] used as style examples
module.exports = (sequelize) => {
  const Brand = sequelize.define('Brand', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    agencyOrganizationId: { type: DataTypes.UUID, allowNull: false },
    key: { type: DataTypes.STRING(40), allowNull: false },
    name: { type: DataTypes.STRING(150), allowNull: false },
    isDefault: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'active', validate: { isIn: [STATUSES] } },
    website: { type: DataTypes.STRING(500), allowNull: true },
    description: { type: DataTypes.TEXT, allowNull: true },
    voice: { type: DataTypes.TEXT, allowNull: true },
    signature: { type: DataTypes.TEXT, allowNull: true },
    senders: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
    services: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
    targetIndustries: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
    examples: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  });

  Brand.STATUSES = STATUSES;
  return Brand;
};
