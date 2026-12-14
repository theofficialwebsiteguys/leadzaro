'use strict';

// Tests never call paid or outside services (AI, search, Stripe), even when
// the developer's .env has keys. dotenv leaves variables that already exist
// (even empty ones) alone, so setting them here wins over .env.
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_WORKSPACE_ID', 'BRAVE_SEARCH_API_KEY', 'SERPER_API_KEY', 'PAGESPEED_API_KEY']) {
  process.env[key] = '';
}
// Payments run against the built-in mock Stripe, never a real account.
process.env.STRIPE_PROVIDER = 'mock';
