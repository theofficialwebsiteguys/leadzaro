const { DataTypes } = require('sequelize');

const KINDS = ['email', 'phone', 'facebook', 'instagram', 'tiktok', 'youtube', 'linkedin', 'x', 'yelp', 'linktree', 'contact_form', 'other'];
const SOURCES = ['website', 'google_places', 'open_data', 'search', 'manual', 'paste', 'legacy', 'import'];
const CONFIDENCE = ['confirmed', 'likely', 'possible'];
const VERIFICATION = ['unverified', 'mx_ok', 'no_mx', 'deliverable', 'risky', 'undeliverable', 'bounced'];
const STATUSES = ['active', 'rejected', 'bounced', 'opted_out'];

// One way to reach a business (V2, ADR 0019): an email, a phone, a social
// profile or a contact form, with where it was found and how sure we are.
// "Found" is not "verified deliverable". The primary active email and
// Facebook page are mirrored onto the Organization for older code.
module.exports = (sequelize) => {
  const ContactPoint = sequelize.define('ContactPoint', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    agencyOrganizationId: { type: DataTypes.UUID, allowNull: false },
    organizationId: { type: DataTypes.UUID, allowNull: false },
    contactId: { type: DataTypes.UUID, allowNull: true },
    kind: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [KINDS] } },
    value: { type: DataTypes.STRING(500), allowNull: false },
    url: { type: DataTypes.STRING(1000), allowNull: true },
    label: { type: DataTypes.STRING(200), allowNull: true },
    source: { type: DataTypes.STRING(30), allowNull: false, defaultValue: 'manual', validate: { isIn: [SOURCES] } },
    sourceUrl: { type: DataTypes.STRING(1000), allowNull: true },
    evidence: { type: DataTypes.TEXT, allowNull: true },
    confidence: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'possible', validate: { isIn: [CONFIDENCE] } },
    verification: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'unverified', validate: { isIn: [VERIFICATION] } },
    status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'active', validate: { isIn: [STATUSES] } },
    isPrimary: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    details: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
    researchRunId: { type: DataTypes.UUID, allowNull: true },
    confirmedByUserId: { type: DataTypes.UUID, allowNull: true },
    confirmedAt: { type: DataTypes.DATE, allowNull: true },
    discoveredAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    lastSeenAt: { type: DataTypes.DATE, allowNull: true },
  });

  ContactPoint.KINDS = KINDS;
  ContactPoint.SOURCES = SOURCES;
  ContactPoint.CONFIDENCE = CONFIDENCE;
  ContactPoint.VERIFICATION = VERIFICATION;
  ContactPoint.STATUSES = STATUSES;

  ContactPoint.associate = (models) => {
    ContactPoint.belongsTo(models.Organization, { foreignKey: 'organizationId', as: 'organization' });
    ContactPoint.belongsTo(models.User, { foreignKey: 'confirmedByUserId', as: 'confirmedBy' });
  };

  return ContactPoint;
};
