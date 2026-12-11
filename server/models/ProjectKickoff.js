const { DataTypes } = require('sequelize');

// Payment and project work are tracked separately (ADR 0018): a kickoff can
// be paid while TWG hasn't reviewed it yet, and nothing here implies work
// has started until a person moves workStatus forward.
const PAYMENT_STATUSES = ['not_started', 'checkout_open', 'processing', 'paid', 'failed'];
const WORK_STATUSES = ['intake', 'ready_for_review', 'in_review', 'in_progress'];

// The online project kickoff (ADR 0018). One row per kickoff; the answers
// are the client's own intake, the tokens and assets live in their own
// tables. Reached publicly only through a hashed access token, and by the
// team through the opportunity it belongs to.
module.exports = (sequelize) => {
  const ProjectKickoff = sequelize.define('ProjectKickoff', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    agencyOrganizationId: { type: DataTypes.UUID, allowNull: false },
    organizationId: { type: DataTypes.UUID, allowNull: true },
    opportunityId: { type: DataTypes.UUID, allowNull: true, unique: true },
    // SHA-256 of the browser's one-time submission key (lets a lost response be retried).
    submissionKey: { type: DataTypes.STRING(100), allowNull: true, unique: true },
    answers: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
    submittedAt: { type: DataTypes.DATE, allowNull: true },
    lastClientUpdateAt: { type: DataTypes.DATE, allowNull: true },
    paymentStatus: {
      type: DataTypes.STRING(20), allowNull: false, defaultValue: 'not_started', validate: { isIn: [PAYMENT_STATUSES] },
    },
    paymentLinkRequestId: { type: DataTypes.UUID, allowNull: true },
    stripeCustomerId: { type: DataTypes.STRING(255), allowNull: true },
    paidAt: { type: DataTypes.DATE, allowNull: true },
    lastReconciledAt: { type: DataTypes.DATE, allowNull: true },
    workStatus: {
      type: DataTypes.STRING(30), allowNull: false, defaultValue: 'intake', validate: { isIn: [WORK_STATUSES] },
    },
    workStatusChangedAt: { type: DataTypes.DATE, allowNull: true },
    workStatusChangedByUserId: { type: DataTypes.UUID, allowNull: true },
    invitationTokenHash: { type: DataTypes.STRING(64), allowNull: true, unique: true },
    invitationExpiresAt: { type: DataTypes.DATE, allowNull: true },
    invitedByUserId: { type: DataTypes.UUID, allowNull: true },
    invitationAcceptedAt: { type: DataTypes.DATE, allowNull: true },
    conversationCompleted: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    clientConfirmationSentAt: { type: DataTypes.DATE, allowNull: true },
    internalNotifiedAt: { type: DataTypes.DATE, allowNull: true },
  });

  ProjectKickoff.PAYMENT_STATUSES = PAYMENT_STATUSES;
  ProjectKickoff.WORK_STATUSES = WORK_STATUSES;

  ProjectKickoff.associate = (models) => {
    ProjectKickoff.belongsTo(models.Opportunity, { foreignKey: 'opportunityId', as: 'opportunity' });
    ProjectKickoff.belongsTo(models.Organization, { foreignKey: 'organizationId', as: 'organization' });
    ProjectKickoff.belongsTo(models.PaymentLinkRequest, { foreignKey: 'paymentLinkRequestId', as: 'paymentLinkRequest' });
    ProjectKickoff.hasMany(models.ProjectKickoffAsset, { foreignKey: 'kickoffId', as: 'assets' });
  };

  return ProjectKickoff;
};
