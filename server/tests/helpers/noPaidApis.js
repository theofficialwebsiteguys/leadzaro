'use strict';

// Tests never call paid or outside services (AI, search, Stripe), even when
// the developer's .env has keys. dotenv leaves variables that already exist
// (even empty ones) alone, so setting them here wins over .env.
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_WORKSPACE_ID', 'BRAVE_SEARCH_API_KEY', 'SERPER_API_KEY', 'PAGESPEED_API_KEY']) {
  process.env[key] = '';
}
// Payments run against the built-in mock Stripe, never a real account.
process.env.STRIPE_PROVIDER = 'mock';
// Tests never send real email, texts or calls: the developer's .env may point
// at a real SMTP server, a connected Gmail or Twilio. Email goes to the
// console adapter, the way it does in CI.
process.env.EMAIL_PROVIDER = 'console';
for (const key of [
  'SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD',
  'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET',
  'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER', 'TWILIO_MESSAGING_SERVICE_SID',
  'SALES_EMAIL_TEST_REDIRECT',
]) {
  process.env[key] = '';
}
