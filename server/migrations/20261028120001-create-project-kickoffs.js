'use strict';

/**
 * ADR 0018: the online project kickoff (the marketing site's /get-started/
 * page). A lead fills in the intake, uploads materials, pays the first
 * month through Stripe Checkout, and can come back later through a scoped,
 * expiring link — no account.
 *
 *  - ProjectKickoffs: one row per kickoff. The intake answers (JSONB),
 *    payment status and project work status are separate columns, never
 *    one combined state. Linked to the prospect Organization/Opportunity
 *    the intake creates (or the one a personalized invitation was made for).
 *  - ProjectKickoffAccessTokens: hashed bearer tokens for the client's
 *    access link. Several can be active at once (the browser's own, the
 *    emailed link, a recovery link) so issuing one never logs another out.
 *  - ProjectKickoffAssets: files the client uploaded. A row exists only
 *    after storage accepted the bytes, so nothing is shown as received
 *    before it was.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('ProjectKickoffs', {
      id: {
        type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true,
      },
      agencyOrganizationId: {
        type: Sequelize.UUID, allowNull: false, references: { model: 'Organizations', key: 'id' },
      },
      organizationId: {
        type: Sequelize.UUID, allowNull: true, references: { model: 'Organizations', key: 'id' }, onDelete: 'SET NULL',
      },
      opportunityId: {
        type: Sequelize.UUID, allowNull: true, unique: true, references: { model: 'Opportunities', key: 'id' }, onDelete: 'SET NULL',
      },
      submissionKey: { type: Sequelize.STRING(100), allowNull: true, unique: true },
      answers: { type: Sequelize.JSONB, allowNull: false, defaultValue: {} },
      submittedAt: { type: Sequelize.DATE, allowNull: true },
      lastClientUpdateAt: { type: Sequelize.DATE, allowNull: true },
      paymentStatus: { type: Sequelize.STRING(20), allowNull: false, defaultValue: 'not_started' },
      paymentLinkRequestId: {
        type: Sequelize.UUID, allowNull: true, references: { model: 'PaymentLinkRequests', key: 'id' }, onDelete: 'SET NULL',
      },
      stripeCustomerId: { type: Sequelize.STRING(255), allowNull: true },
      paidAt: { type: Sequelize.DATE, allowNull: true },
      lastReconciledAt: { type: Sequelize.DATE, allowNull: true },
      workStatus: { type: Sequelize.STRING(30), allowNull: false, defaultValue: 'intake' },
      workStatusChangedAt: { type: Sequelize.DATE, allowNull: true },
      workStatusChangedByUserId: {
        type: Sequelize.UUID, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL',
      },
      invitationTokenHash: { type: Sequelize.STRING(64), allowNull: true, unique: true },
      invitationExpiresAt: { type: Sequelize.DATE, allowNull: true },
      invitedByUserId: {
        type: Sequelize.UUID, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL',
      },
      invitationAcceptedAt: { type: Sequelize.DATE, allowNull: true },
      conversationCompleted: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      clientConfirmationSentAt: { type: Sequelize.DATE, allowNull: true },
      internalNotifiedAt: { type: Sequelize.DATE, allowNull: true },
      createdAt: { type: Sequelize.DATE, allowNull: false },
      updatedAt: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex('ProjectKickoffs', ['agencyOrganizationId', 'paymentStatus']);

    await queryInterface.createTable('ProjectKickoffAccessTokens', {
      id: {
        type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true,
      },
      kickoffId: {
        type: Sequelize.UUID, allowNull: false, references: { model: 'ProjectKickoffs', key: 'id' }, onDelete: 'CASCADE',
      },
      tokenHash: { type: Sequelize.STRING(64), allowNull: false, unique: true },
      purpose: { type: Sequelize.STRING(20), allowNull: false },
      expiresAt: { type: Sequelize.DATE, allowNull: false },
      lastUsedAt: { type: Sequelize.DATE, allowNull: true },
      revokedAt: { type: Sequelize.DATE, allowNull: true },
      createdAt: { type: Sequelize.DATE, allowNull: false },
      updatedAt: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex('ProjectKickoffAccessTokens', ['kickoffId']);

    await queryInterface.createTable('ProjectKickoffAssets', {
      id: {
        type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true,
      },
      kickoffId: {
        type: Sequelize.UUID, allowNull: false, references: { model: 'ProjectKickoffs', key: 'id' }, onDelete: 'CASCADE',
      },
      agencyOrganizationId: {
        type: Sequelize.UUID, allowNull: false, references: { model: 'Organizations', key: 'id' },
      },
      kind: { type: Sequelize.STRING(20), allowNull: false },
      status: { type: Sequelize.STRING(20), allowNull: false, defaultValue: 'stored' },
      storageKey: { type: Sequelize.STRING(500), allowNull: false },
      originalName: { type: Sequelize.STRING(255), allowNull: false },
      mimeType: { type: Sequelize.STRING(100), allowNull: false },
      sizeBytes: { type: Sequelize.INTEGER, allowNull: false },
      removedAt: { type: Sequelize.DATE, allowNull: true },
      createdAt: { type: Sequelize.DATE, allowNull: false },
      updatedAt: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex('ProjectKickoffAssets', ['kickoffId', 'status']);
  },

  async down(queryInterface) {
    await queryInterface.dropTable('ProjectKickoffAssets');
    await queryInterface.dropTable('ProjectKickoffAccessTokens');
    await queryInterface.dropTable('ProjectKickoffs');
  },
};
