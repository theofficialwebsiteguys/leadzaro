# ADR 0019 — Leadzaro V2: outreach-first, research-led refactor

Status: Accepted (2026-12-11). The full plan is in `LEADZARO_V2_PLAN.md`, which is the source of truth for V2 work. This ADR records only the direction and the decisions that affect the architecture.

## Context

ADRs 0011–0017 produced a guided, role-based sales CRM. It works, but it feels heavy:

- **The deal model is overloaded.** `Opportunity` has 62 columns and three overlapping status axes.
- **One business is spread across five screens.**
- **Contact research is weak.** It checks only the business's own website, uses regex parsing, never detects Instagram, does nothing for businesses without a website, and runs in memory, so its work is lost on restart.

## Decision

1. **The product direction is outreach-first.** The flow is discover → research automatically → explain why to contact → draft → send or hand off → track replies → follow up → convert. CRM state is updated by events, not managed by hand.
2. **Research comes first.**
   - Phase 1 rebuilds contact research inside the existing screens. It is measured against a fixed benchmark and judged on "contactable with confidence", not on "email found".
   - Navigation, Today and the outreach session are rebuilt in Phase 3, once the data exists.
3. **New infrastructure stays within the current stack.**
   - pg-boss provides a durable job queue on the existing Postgres, running in the web process at first. There is no Redis and no Playwright.
   - cheerio does HTML parsing.
   - A single AI provider (Anthropic) sits behind an adapter: Claude Haiku 5.5 for analysis and classification, Claude Sonnet 5.5 for drafts.
4. **New data is added beside the old.** New tables: `ContactPoints`, `ResearchRuns`, `Findings`, `Brands`, `ApiUsageEvents`, `SavedSearches`/`DiscoveredPlaces`, `SuppressionEntries`. Legacy columns stay in sync for compatibility, and nothing is dropped during V2.
   - The model for a reason to contact a business is named `Finding`, so it isn't confused with the existing `Opportunity` deal model.
5. **Humans stay in control.**
   - Every outbound message needs a human action.
   - Instagram, Facebook and contact forms are manual-assisted (copy, open, confirm); their APIs cannot start a conversation.
   - Facebook and Instagram pages are never fetched.
   - Website and search content is treated as untrusted data in prompts.
6. **Gmail reply sync uses the Internal Workspace OAuth app.** All senders are on the TWG Workspace, and CannaOS sends through send-as addresses, so the restricted `gmail.readonly` scope needs no Google verification.
7. **Paid services sit behind a cost ledger and budgets.** When a budget runs out, the step is skipped and manual work continues.

## Consequences

- The ADR 0018 kickoff work is parked on branch `kickoff-wip` and resumes in Phase 5.
- Existing permissions, closing approval (ADR 0016), Stripe, Namecheap and the client hub are preserved unchanged.
- Old routes redirect when Phase 3 replaces their screens.
