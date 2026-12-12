const { DataTypes } = require('sequelize');

const CATEGORIES = [
  'no_website', 'social_only', 'site_unreachable', 'not_https', 'not_mobile_friendly', 'slow_mobile',
  'no_contact_form', 'no_online_booking', 'no_online_ordering', 'outdated_site', 'no_app', 'other',
];
const SOURCES = ['check', 'ai', 'employee'];
const CONFIDENCE = ['confirmed', 'likely', 'possible'];
const STATUSES = ['suggested', 'confirmed', 'dismissed'];

// An opportunity seen at a business (V2, ADR 0019), shown to people as
// "Opportunities". Named Finding in code so it isn't confused with the
// Opportunity (deal) model. Every finding carries its evidence; anything
// about something missing is worded as "couldn't find", with the pages checked.
module.exports = (sequelize) => {
  const Finding = sequelize.define('Finding', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    agencyOrganizationId: { type: DataTypes.UUID, allowNull: false },
    organizationId: { type: DataTypes.UUID, allowNull: false },
    category: { type: DataTypes.STRING(40), allowNull: false, validate: { isIn: [CATEGORIES] } },
    checkKey: { type: DataTypes.STRING(60), allowNull: true },
    observation: { type: DataTypes.TEXT, allowNull: false },
    evidence: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
    confidence: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'likely', validate: { isIn: [CONFIDENCE] } },
    source: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'check', validate: { isIn: [SOURCES] } },
    suggestedService: { type: DataTypes.STRING(60), allowNull: true },
    benefit: { type: DataTypes.TEXT, allowNull: true },
    angle: { type: DataTypes.TEXT, allowNull: true },
    priority: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'suggested', validate: { isIn: [STATUSES] } },
    researchRunId: { type: DataTypes.UUID, allowNull: true },
    createdByUserId: { type: DataTypes.UUID, allowNull: true },
    statusChangedByUserId: { type: DataTypes.UUID, allowNull: true },
    statusChangedAt: { type: DataTypes.DATE, allowNull: true },
  });

  Finding.CATEGORIES = CATEGORIES;
  Finding.SOURCES = SOURCES;
  Finding.CONFIDENCE = CONFIDENCE;
  Finding.STATUSES = STATUSES;
  return Finding;
};
