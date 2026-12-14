'use strict';

module.exports = {
  rootDir: '../..',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/server/tests/**/*.test.js'],
  globalSetup: '<rootDir>/server/tests/helpers/globalSetup.js',
  setupFiles: ['<rootDir>/server/tests/helpers/noPaidApis.js'],
  testTimeout: 20000,
  verbose: true,
};
