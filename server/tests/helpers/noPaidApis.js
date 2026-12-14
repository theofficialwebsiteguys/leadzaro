'use strict';

// Tests never call paid or outside AI/search services, even when the
// developer's .env has keys. dotenv leaves variables that already exist
// (even empty ones) alone, so blanking them here keeps them blank.
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_WORKSPACE_ID', 'BRAVE_SEARCH_API_KEY', 'SERPER_API_KEY', 'PAGESPEED_API_KEY']) {
  process.env[key] = '';
}
