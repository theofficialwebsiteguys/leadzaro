# Leadzaro 2.0 — Plan and progress (source of truth)

**Status:** the direction was approved on 2026-12-11. V2 work happens on branch `leadzaro-v2`. Progress is tracked in **§14** below; update it at every checkpoint.

**For a new Claude Code session:**
1. Read §12 (decisions) and §14 (progress) first.
2. Work only on the current phase.
3. Follow the execution style in §12.10: lean, with no subagents or screenshots.
4. Verify any claim in §1–2 against the code before relying on it, because the code changes.

## Context

Leadzaro grew through ADRs 0011–0018 into a guided, role-based sales CRM. The team finds it heavy, and contact research, the main pain point, misses too often. V2 changes Leadzaro into an outreach-first workspace:

**discover → research automatically → explain why to contact → draft a personal message → send or hand off → track replies → follow up → convert.**

The CRM records stay, but they are updated by events, not by hand. The budget for new services is about $20–50/month, and the work must ship in increments the team can use as each one lands.

---

## 1. What the code actually does today (checked 2026-12-11)

| Area | Current implementation | Verdict |
|---|---|---|
| Business record | `Organization` (prospect→client) + `Contact` people; email/facebookUrl/socialLinks + 3 JSONB blobs (`emailDiscovery`, `emailSources`, `detailsSource`) | Keep the entity; replace the blobs with a proper contact-method table |
| Deal | `Opportunity` with **62 columns** and 3 overlapping status axes: `stage` (8), `qualificationStatus` (6), `closingStatus`; also BANT fields, `research` JSONB, `emailDraft`, meeting/proposal/payment fields, and `lifecycleOf()` derives a 10-value lifecycle | The main source of the "CRM-heavy" feel at the data level |
| Discovery | `server/services/leadSearchService.js` `searchGuided()`: Places Text Search (New), presets in `core/crm/searchCatalog.js`, chain filter, in-memory 15-min cache | Good base; has a cost bug and no pagination or persistence (see §2) |
| Contact research | `server/modules/sales/contactDiscoveryService.js`: regex HTML parsing of homepage + ≤4 contact/about pages; Facebook links only | Main cause of poor results (see §2) |
| Enrichment | `core/integrations/enrichment/enrichmentAdapter.js`: mock/disabled only | Remove; superseded |
| Website audit | `core/crm/websiteAuditor.js`: rule-based on stored data and **never fetches the site** (written before `safeFetch` existed); public share page `/audit/:token` | Reuse the share page; replace the generator |
| Scoring | `core/crm/scoring.js`: explainable 0–100 rule score | Keep the idea; extend it |
| Outreach log | `OutreachActivity` (channel, direction, provider ids, idempotency key, subject/body, status) | Strong foundation for the timeline and inbox |
| Email | Per-user Gmail OAuth, **`gmail.send` scope only** (`modules/mailbox/gmailConnectionService.js`); refresh tokens encrypted (`core/security/secretBox.js`) | Sending works; **replies are invisible** (logged manually through `replyNeededSince`) |
| Drafting | `introEmailService.js`: template and briefing, no AI provider anywhere | Replace with AI and keep the template as a fallback |
| Jobs | `core/jobs/background.js`: fire-and-forget promises, an in-memory queue of 3, in-memory caches; `scheduler.js` runs an hourly in-process tick | Not durable: lost on dyno restart, no retries, no cost tracking |
| Safety | `core/security/safeFetch.js`: SSRF guard with DNS pinning and redirect checks; `assertNotSuppressed`/`assertNotRepeat` in `outreachService.js`; DNC; audit log | Keep and build on |
| Navigation | `layout/sidebar/sidebar.component.ts`: short per-role menus ("Working as"); routes my-work, qualify (5-step), work/:id, leads, outreach, search, reports, team-work, clients, domains | The menu is fine. The heaviness is **too many overlapping screens for one business**: qualify flow, lead page, work screen, conversations, My Work |
| Conversion | Stripe payment links, webhook ledger, closing approval (payment ≠ approval, ADR 0016), `/get-started/:slug`, **ADR 0018 kickoff, uncommitted on `main`** | Preserve |
| SMS/calls | Twilio send/inbound plumbing in `outreachService.js` | Keep; not used for cold outreach |

## 2. Why research misses emails and social profiles (root causes)

1. **No automated research for the best leads.** When a business has no website (the core $99 target), `discover()` returns `needs_review` right away (contactDiscoveryService.js:207-214). Nothing is searched.
2. **Instagram is never detected.** Only Facebook links are extracted. TikTok, Yelp and Linktree are ignored, and JSON-LD `sameAs` is not parsed.
3. **The business's own site is the only source.** There is no external search, so a Facebook page that the site doesn't link is never found.
4. **Crawl coverage is narrow.** The crawl reads the homepage plus up to 4 links whose URL or anchor text matches contact|about|… It skips privacy/terms pages (often the only place an email appears), sitemap.xml, footer links on inner pages, `[at]`/`(at)` obfuscation, and `tel:` links. Regex parsing of HTML is fragile.
5. **Contact forms aren't treated as a contact method.** Many small businesses publish only a form, so "no email found" is recorded when the business is actually reachable.
6. **No JS rendering.** Some builders and widgets inject contact details client-side. The share of misses this causes is unknown, so it must be measured before Playwright is added.
7. **Possible bot blocking.** The custom UA `LeadzaroContactCheck/1.0` may get 403s from Cloudflare, Wordfence or Sucuri. Failure kinds are recorded but never analysed.
8. **Places cost and coverage bugs.** The Text Search mask already includes Enterprise fields (`websiteUri`, `rating`, `userRatingCount`), so adding `nationalPhoneNumber` costs nothing. The code instead makes **separate Place Details (Enterprise) calls** for "Reveal phone" and row expansion: extra cost and extra clicks. Each query is capped at 20 results (no `nextPageToken`), and results are never stored, so "continue this search" and "don't pay twice" are impossible.
9. **Work is lost.** The in-memory result cache and queue disappear when the dyno restarts, so checks are redone.

The success metric should be **"contactable with confidence"** (email OR confirmed social profile OR contact form), not "email found".

## 3. Preserve / consolidate / retire

**Preserve:** server-side roles and permissions; Organization as the single business record (prospect→client); merge/dedupe logic (`qualificationService` `normalizeSubmission`/`applyResearch`/`findMatches`); DNC and suppression; chain filter; `safeFetch`; per-user Gmail OAuth and `secretBox`; `OutreachActivity` with idempotency; closing approval; Stripe, webhook ledger and payment links; Namecheap/domains; client hub; kickoff (ADR 0018); public audit page; audit log; notifications; `searchCatalog` presets and territories; explainable scoring; WorkCredit attribution.

**Consolidate:**
- `/app/search` → **Find**
- `/app/qualify` 5-step flow → a single-card **Review** queue inside Find
- `/app/my-work` → **Today**
- `/app/work/:id` + `/app/leads/:id` → one **Business drawer** plus the session card
- `/app/outreach` Conversations → **Inbox**
- My numbers, Dashboard and Team work → **Reports** (admin) plus one progress line on Today
- Self-recorded WorkSession timers → recorded automatically by Outreach and Review sessions

**Retire (stop using, keep the tables until a later cleanup):**
- `EnrichmentAdapter` (mock)
- the generator in `websiteAuditor.js`
- the `Lead` global Places cache → replaced by `DiscoveredPlaces`
- `SavedLead`
- `ResearchClaim` → claim fields on the deal
- `Opportunity.emailDraft` → per-channel drafts
- the `emailDiscovery`, `emailSources` and `detailsSource` blobs

Old routes redirect to their new homes.

## 4. Navigation and screens

Primary navigation: **Today · Find · Outreach · Inbox · Clients**. Search all businesses with a global ⌘K box instead of a menu item. The admin menu (gear) holds Reports, Team activity, Domains, and Settings (Brands, Outreach rules and cadence, Budgets & usage, Integrations, Team). Each role sees a subset, and the server enforces it:

| Role | Sees |
|---|---|
| Qualifier | Today, Find |
| Sales | Today, Outreach, Inbox |
| Client manager | Today, Clients |
| Admin | Everything |

One person can do the whole flow: the Review step is optional when research is confident, and the session card allows inline confirmation.

- **Today**: work only, in priority order:
  1. Replies needing a response
  2. Follow-ups due
  3. **Start outreach session (N ready)**
  4. Research to confirm
  5. Interested / payment pending

  Below that, one line of daily progress. No charts.
- **Find**: guided filters: industry preset, area (city/county/radius), website (has/none), min reviews, independent only, not yet in Leadzaro. Each filter is labelled as a provider filter or a "checked after research" filter. Also: saved searches with "continue" (skips businesses already seen), a results list with live research progress, and a **Review** tab (one card per business: contact methods with confidence plus opportunities, then *Approve / Needs research / Not a fit*).
- **Outreach session**: a queue of ready businesses, one card at a time. The left side shows facts, opportunities with evidence, and contact methods with confidence. The right side shows channel tabs with the draft.

  Actions and keys:

  | Action | Key |
  |---|---|
  | Send email | E |
  | Copy & open Instagram (`ig.me/m/…`) | I |
  | Copy & open Facebook (`m.me/…`) | F |
  | Copy & open contact form | C |
  | Regenerate / shorter / tone / angle | — |
  | Skip | S |
  | Not a fit | X |
  | Needs research | R |
  | Next | → |

  Manual channels ask "Sent?" and are never marked sent automatically. The next two businesses are preloaded and their drafts pre-generated. Opening a business claims it so two people can't contact it. The session runs as a WorkSession.
- **Inbox**: tabs for Needs reply · Interested · Follow-up due · Waiting · Closed. Opening one shows the conversation timeline (all channels, notes, research events), the AI-detected intent, a suggested reply (editable), and a fast "log reply from Instagram/Facebook/phone" box.
- **Business drawer** (opens from anywhere): timeline, contact methods, opportunities, deal/payment actions, merge.
- **Clients**: the existing client hub, unchanged.

## 5. Research and contact discovery engine

A durable job, `research.business`, runs for each business. Each step stores its evidence and cost, and the job **stops early once the business is contactable and has an opportunity**.

0. **Reuse.** Match on place_id, domain, phone, or name+address. If the business was researched in the last N days, reuse that result.
1. **Places** (from the search itself): name, address, phone (added to the Text Search mask), website, rating/reviews, type, status, Maps URL.
2. **Website crawl** (if the business has a real site). Uses `safeFetch`, honours robots.txt, and is capped at about 8 pages, 2 MB and 20 s per business. Parses with **cheerio** (new dependency: real DOM parsing in place of regex).
   - **Pages read:** home, contact/about/team/location, privacy/terms, sitemap lookups, footer links.
   - **Extracted:** emails (mailto, text, Cloudflare, `[at]`/`(at)`, JSON-LD), phones (`tel:`), every social link (FB, IG, TikTok, YouTube, LinkedIn, X, Yelp, Linktree), JSON-LD LocalBusiness, **contact forms** (and whether they have a CAPTCHA), booking/ordering/e-commerce widgets, CMS/builder, copyright year, viewport, SSL/redirects.
   - **User agent:** an honest, identifying one (decided 2026-12-11). A 403 or bot challenge means "this site declines automated checks". The site is **not evaded** (no browser impersonation); the business goes to external search and the manual path instead.
   - **No Playwright yet.** Pages that look JS-rendered are flagged and counted.
3. **External search, only for gaps** (no website, no email, or no FB/IG). A provider adapter is called at most 3 times per business:
   - `"Name" City ST`, to classify the results as official site, FB, IG, Yelp or directory
   - `"Name" City email`, only if there is still no email
   - `"Name" City instagram`, only if there is still no social profile

   Emails and phones are extracted from result snippets only. Facebook and Instagram pages are **never fetched**. An official site found this way is fed back into step 2.
4. **Identity matching** produces a confidence level for each social profile:

   | Confidence | Evidence |
   |---|---|
   | *confirmed* | Linked from the official site or the Places website field |
   | *likely* | Search title/snippet has the name plus the town or the phone number |
   | *possible* | Name only |

   Signals that lower confidence: a different state, "personal profile" patterns, fan pages. Likely and possible profiles get a one-click confirm card with the snippet and an open-link button.
5. **Validation.** Free checks run on everything: syntax, MX lookup, own-domain vs free-provider, role address. **Paid mailbox verification runs only just before the first send**, through an optional adapter. Nothing is ever guessed.
6. **Eligibility.** A business is *ready* if it has at least one eligible contact method (an email at likely confidence or better that is not suppressed, OR a confirmed social profile, OR a contact form) **and** at least one opportunity. Otherwise it goes to Review. Missing fields never block.
7. **Manual research boost: "paste anything".** The employee copies a Facebook About section (or any text) into Leadzaro, and the parser pulls out the email, phone, website and social links, recording "Facebook page (manual)" as the source.

Research runs **just in time**: when a business is added to a queue or saved from a search, and sized to the outreach capacity for about the next two weeks. Bulk-researching thousands of businesses would only produce stale data and cost money.

## 6. Opportunity intelligence

- **Deterministic checks first:**
  - no website / social-only presence
  - SSL and http→https
  - mobile viewport
  - PageSpeed Insights mobile score, also used to get a screenshot (PSI API is free with a key; quota to verify)
  - contact/quote form present
  - booking widget present
  - ordering or e-commerce present
  - copyright year, CMS age signals
  - broken homepage links (sampled)
  - for dispensaries: app-store links / app banner
- **AI interprets; it doesn't invent.** Haiku 5.5 receives the extracted facts (plus the PSI screenshot for "looks dated", which is always marked *needs review*). It returns structured findings, and each finding must reference the checks that support it. A finding that says something is absent ("no booking") is worded as "couldn't find online booking on the site" and carries evidence of which pages were checked.
- Each **Finding** has: category, observation, evidence (URL/check/value), confidence, source (check/AI/employee), suggested service (from the brand's catalogue), benefit, angle, priority, and status (suggested/confirmed/dismissed). Employees can add their own observations in plain language.
- **Priority** extends `scoring.js` with: opportunity strength, contactability, service fit, distance, activity (reviews, recent posts if visible in snippets), and previous contact/client status. The output is a plain-language reason list, for example "No website · Active Facebook · Public Gmail address · Fits $99 Build". Conversion-weighted scoring waits until there are about 3 months of data.

## 7. AI and outreach architecture

- **One provider: Anthropic** (`@anthropic-ai/sdk`), behind a small adapter with a model chosen per task in settings. There are no agent frameworks; each call is a single structured request.

  | Task | Model | Est. cost |
  |---|---|---|
  | Website/opportunity analysis, reply-intent classification, profile tie-breaks | Claude Haiku 5.5 ($0.10/$0.50 per M tokens) | ≈ $0.001–0.002 per call |
  | Outreach drafts + suggested replies | Claude Sonnet 5.5 ($2/$10) | ≈ $0.02 for **all channels in one call** |
  | Drafts on Opus 5.5 instead ($4/$20) | | ≈ $0.04 per draft |

  Plan: run Sonnet vs Opus side by side on 20 real businesses before choosing.
- **Prompt caching** covers the brand profile, the style rules, and 3–5 approved example messages, picked from the same brand, channel and opportunity category, favouring ones that got replies. This is the learning loop; no fine-tuning.
- **Batch API (50% off)** is optional, for drafting tomorrow's queue overnight.
- Drafts are stored per channel with a hash of their inputs. They are regenerated only when the inputs change or the employee asks.
- **Guardrails:**
  - Website and search text sits in a delimited untrusted-data block, and the system prompt says it is data, not instructions. The model has no tools.
  - Output is schema-constrained and must list `usedFindingIds`; the UI shows which evidence was used.
  - A post-check flags any price that isn't in the brand's catalogue, and any claim that has no finding behind it.
  - Every outbound message needs a human click.
  - If AI is off or over budget, the existing template drafts are used.
- **Channels:**

  | Channel | How it works |
  |---|---|
  | Email (Gmail API, sent from the user's mailbox) | Automated send after approval. Plain text, no tracking pixel, at most one link in the first message, opt-out line, sender's business address. |
  | Instagram, Facebook | Copy and open a deep link, then confirm. The API cannot start cold conversations (verified, see §10). |
  | Contact form | Copy and open the form, then confirm. Never submitted automatically; no CAPTCHA bypass. |
  | SMS, WhatsApp | Only for replies or contacts who have opted in. No cold sending: TCPA/10DLC rules, and WhatsApp needs opt-in. |
  | Google Business Profile chat | Not available: Google shut it down in 2024 (from prior knowledge, not re-checked). |
- **Brands** (TWG, CannaOS): a `Brand` record holds services and pricing (linked to `ServicePlan`), voice instructions, signature, sender/send-as addresses, portfolio, target industries, opportunity categories and cadence. A deal is bound to a brand, so drafts and pricing come from that brand only and the sender must be allowed for that brand.

## 8. Inbox, follow-ups and lifecycle

- **Gmail inbound:**
  - Add `gmail.readonly` (a restricted scope). With an **Internal** Workspace OAuth app, Google verification/CASA is not needed. With external or personal Gmail accounts, it is (decision in §12).
  - Sync by polling `history.list` every 2–5 min per mailbox from a pg-boss cron job. Pub/Sub push comes later, and only if latency matters.
  - Only messages matched to known businesses are ingested: by Gmail threadId of a message we sent, or by the sender address matching a contact method. Personal mail is never imported.
  - Bounce detection marks the address bad and stops the sequence. Opt-out wording or intent adds the address to the **global suppression list**.
- **Reply intent** (Haiku), one of: interested · pricing · examples · question · not interested · has provider · later (with a date) · out of office · wrong contact · unsubscribe. Each comes with a recommended next action and a suggested reply (Sonnet), never with invented prices or promises.
- **Cadence** is set per brand. Default:

  | Day | Step |
  |---|---|
  | 0 | Intro |
  | 4 | Follow-up review |
  | 8 | Try a different channel |
  | 15 | Final follow-up |

  Each step is approval-based and appears in Follow-ups due with a lazily drafted message. A sequence stops on: reply, decline, opt-out, bounce, client, pause, or a "contact later" date (which snoozes it). Manual channels need a confirmation that nobody replied before the next step.
- **Lifecycle (one field, set by events):** `discovered → ready → contacted → replied → interested → won | closed`.
  - Separate flags: `doNotContact`, `snoozedUntil`, research status.
  - Today and Inbox queues are computed from this state plus activity timestamps.
  - Existing `stage`, `qualificationStatus` and `closingStatus` are kept and mapped for compatibility. The closing-approval and payment sub-steps stay inside "interested".

## 9. Database and backend changes (all additive and backward-compatible)

**New tables:**

| Table | Holds |
|---|---|
| `ContactPoints` | kind, value/url, source, sourceUrl, evidence, confidence, verification, confirmedBy/At, discoveredAt, lastSeenAt, status, isPrimary, optional contactId |
| `ResearchRuns` | Per-step status, evidence and cost |
| `Findings` | The "opportunity" observations. Named `Finding` in code so it isn't confused with the existing `Opportunity` deal model. The UI calls them "Opportunities". |
| `Brands`, `PortfolioItems` | Brand profiles and portfolio |
| `SavedSearches`, `DiscoveredPlaces` | place_id plus our status only, which Places terms allow us to store |
| `ApiUsageEvents` | provider, operation, units, estimated cost, business/run/user |
| `SuppressionEntries` | email / domain / phone / business, with reason and source |

**Columns added:**
- `Opportunities`: brandId, outreachState (+changedAt), cadenceStep, followUpPausedAt, snoozedUntil, claimedByUserId/claimedUntil, drafts JSONB
- `OutreachActivities`: providerThreadId, brandId, contactPointId, intent, draftOrigin (AI text vs sent text)
- `UserMailboxConnections`: gmailHistoryId, lastSyncedAt, allowed brands/send-as
- `ServicePlans`: brandId

**Compatibility and backfill:**
- `Organization.email`, `facebookUrl` and `socialLinks` stay, synced from primary ContactPoints, so kickoff, clients and sending keep working.
- Backfill migrations from the old blobs and fields.
- Nothing is dropped in V2; cleanup is a later, separate step.

**Backend modules and dependencies:**
- `core/jobs/queue.js`: **pg-boss**, using the existing Postgres, running inside the web dyno at first. It covers retries, singleton keys, throttling and cron. Over time it replaces both the in-memory background runner and the hourly tick.
- `core/usage`: the cost ledger, plus a budget guard checked before every paid call. Budgets: monthly per provider, daily, and per business. When a budget runs out, the step is skipped with a "budget reached" message and manual work continues.
- `core/integrations/search` (Brave/Serper adapters) and `core/integrations/ai` (Anthropic adapter, prompts, schemas)
- Modules: `modules/research`, `modules/brands`, `modules/inbox`, plus a session API in `modules/sales`
- New dependencies, each justified: `cheerio`, `pg-boss`, `@anthropic-ai/sdk`. No Redis, no Playwright, no agent framework.

**New env vars:** `ANTHROPIC_API_KEY`, `SEARCH_PROVIDER` + `BRAVE_SEARCH_API_KEY` (or `SERPER_API_KEY`), `PAGESPEED_API_KEY` (optional), `EMAIL_VERIFY_PROVIDER` + key (optional), `JOBS_IN_PROCESS=true`.

## 10. External services: verified facts and estimated costs

Verified 2026-12-11:

- **Google Places (New):**
  - Text Search Enterprise costs $35/1k requests with **1,000 free/month**. One request returns up to 20 places, so up to about 20k listings a month are free.
  - Place Details Enterprise costs $20/1k (1,000 free). Geocoding costs $5/1k (10k free).
  - `websiteUri`, `nationalPhoneNumber`, `rating` and `userRatingCount` are all Enterprise fields; `nextPageToken` is billed as Essentials.
- **Brave Search API:** $5/1k requests, with $5 of credit a month (about 1k free). The free tier was dropped in Feb 2026 and a card is required. Attribution may be required for the credit (to verify).
- **Serper** (Google results, third-party reseller): about $1/1k at the 50k pack, falling to $0.30 at volume, with 2,500 free queries. Its ToS position on Google data is greyer.
- **Email verification:**
  - MillionVerifier: about $3.70/1k at the entry tier, about $0.36/1k at volume
  - Reoon: about $1/1k, possibly some free monthly credits
  - ZeroBounce: much more expensive

  These are third-party reports; confirm with each vendor.
- **Instagram/Messenger APIs:** a business can only reply within 24 h of a user's message (7 days with the human-agent tag). **They cannot start a conversation.** Inbound sync works only for our own account's inbox.
- **Gmail:** `gmail.readonly` is restricted (verification and a security assessment for external apps). Push needs Pub/Sub and a watch renewed every 7 days. Sending through the API is free.
- **AI:** Claude Haiku 5.5 is $0.10/$0.50 and Sonnet 5.5 is $2/$10 per M tokens. Gemini Flash-Lite and GPT mini-class models are in the same range (third-party figures, unverified). **AI is not the cost driver.**

**Monthly cost estimate.** Assumptions:
- Half of researched businesses are contacted.
- About 1 search query per researched business.
- Analysis ≈ $0.002 per business.
- Drafts ≈ $0.02 and follow-up drafts ≈ $0.01 per contacted business.
- Paid verification for about 60% of contacted (email) at ≈ $0.004.
- Places stays inside the free tier at every volume.

| Researched / contacted | Places | Search (Brave) | AI analysis | AI drafts + follow-ups | Verify | **Total** |
|---|---|---|---|---|---|---|
| 100 / 50 | $0 | $0 (credit) | $0.20 | $1.50 | $0.12 | **≈ $2** |
| 500 / 250 | $0 | $0 (credit) | $1 | $7.50 | $0.60 | **≈ $9** |
| 1,000 / 500 | $0 | ≈ $0 (credit) | $2 | $15 | $1.20 | **≈ $18** |
| 3,000 / 1,500 | $0 | $10 | $6 | $45 | $3.60 | **≈ $65** |
| 5,000 / 2,500 | $0 | $20 | $10 | $75 | $6 | **≈ $111** |

How the top rows change with cheaper choices:
- Haiku for drafts brings 5,000/2,500 to about $45.
- Serper instead of Brave saves about $15–20 at the top volumes.
- Infrastructure adds **$0** (pg-boss in the existing web dyno and Postgres). A separate worker dyno, if ever needed, costs about $7–25/month.

**Reality check.** Growing from 20 to 100 clients is about +80 clients. If roughly 1% of contacted businesses convert (an assumption to measure), that means about 8k contacts a year: **~700 contacted/month, or ~35 per workday.** That sits in the $10–20/month band. Gmail deliverability favours about 30–50 cold emails per mailbox per day, so the 3k–5k tiers would need more mailboxes and people, not more software.

## 11. Phases (research first, because it's the biggest pain and needs no new UI)

Every phase gate includes: migrations up/down on the dev DB, one `ng build`, targeted tests only for security-critical parts (SSRF/crawl limits, permissions on new endpoints, suppression, budget guard), and a manual test list. Each finished phase gets a short completion note in this file (lean; no full report template).

- **Phase 0 — Baseline (small)**
  - Resolve the uncommitted ADR 0018 kickoff work.
  - Record ADR 0019 (V2 direction).
  - Commit this plan.
  - Add a read-only **research benchmark script**: about 100 real businesses (with and without websites), measuring the rates for found email / FB / IG / contact form / any contactable.
- **Phase 1 — Research engine v2** (inside the existing screens)
  - pg-boss, ResearchRuns, the usage ledger and budgets
  - ContactPoints with backfill
  - cheerio crawler upgrade
  - search adapter (bake-off of Brave vs Serper on the benchmark set)
  - identity matching with confidence, paste-anything parser
  - Places fixes: phone in the mask, no extra Details calls, pagination, SavedSearches/DiscoveredPlaces with "continue"

  **Gate:** a measured improvement on the benchmark, with costs logged.
- **Phase 2 — Opportunities, brands and AI drafts** (still in the existing work screen)
  - Brands (TWG, CannaOS) linked to ServicePlans
  - deterministic checks + PSI, Findings, explainable priority
  - Anthropic adapter: Haiku analysis, Sonnet multi-channel drafts with guardrails and the template fallback

  **Gate:** 20-business draft review (Sonnet vs Opus).
- **Phase 3 — Simplified app**
  - lifecycle field, updated by events
  - new navigation (Today / Find / Outreach / Inbox / Clients), Business drawer, ⌘K search
  - Outreach session mode (keys, preload, claim, deep links, confirm-sent)
  - Today replaces My Work; the Review queue replaces the 5-step qualify flow
  - old routes redirect
- **Phase 4 — Inbox and follow-ups**
  - Gmail readonly re-consent and polling sync, thread matching, bounces
  - global suppression and an opt-out footer
  - reply intent and suggested replies, Inbox views
  - cadence engine with approvals and stop rules
  - manual-channel reply logging
- **Phase 5 — Conversion and learning**
  - portfolio matching
  - upgraded shareable audit (real crawl + PSI)
  - "send next steps" link (reuses get-started + kickoff + Stripe)
  - funnel reports: by industry, channel, opportunity, brand and employee; unique businesses vs messages; cost per qualified business and per client
  - approved-example learning loop
- **Phase 6 — Optional, only if the numbers justify it:** Playwright rendering, paid verification at discovery time, Meta inbound sync for our own accounts, Gmail Pub/Sub push, website previews (evaluate reusing `core/codegen` and `website-design`), a sending domain separate from the main one.

## 12. Decisions

**Settled with the user (2026-12-11):**
1. **Phase order: research first.** Phase 1 is research engine v2 inside the existing screens. The navigation, Today and session rebuild is Phase 3.
2. **Draft model: Claude Sonnet 5.5** for outreach drafts and suggested replies. Claude Haiku 5.5 handles analysis and reply intent. The model is a per-task setting, and a 20-business Sonnet vs Opus comparison runs in Phase 2.
3. **Mailboxes: everyone is on the one TWG Google Workspace.**
   - Gmail reply sync uses an **Internal** OAuth app, so no Google verification or CASA is needed. (Manual check: the consent screen must say "Internal".)
   - CannaOS sends through a secondary domain or send-as alias in the same Workspace. A brand's allowed senders are send-as addresses.
4. **ADR 0018 kickoff work: park it.** Commit it untouched to branch `kickoff-wip`, so `main` is clean and no tokens are spent finishing it now. Bring it back in Phase 5 as the "send next steps / pay" link.

**Defaults (no question needed; change any time):**
5. Search provider: a Brave vs Serper bake-off on the benchmark set in Phase 1, using free credits. Pick the one with the better find-rate per dollar.
6. Cold email goes from each person's own mailbox on the main domain at no more than 30–50 per mailbox per day. A separate sending domain is revisited in Phase 6 only if bounce or spam signals appear.
7. Roles: Qualifier and Sales stay as permission bundles. The handoff is optional when research is confident, and the server enforces everything.
8. Places data: keep place_id and our own verified fields long-term. Fields that come from Places are labelled with Google as the source and refreshed on demand.
9. Brands: one active outreach per business, across both brands.
10. Execution style: lean.
    - No subagents or review agents (this overrides the `fable-phase-reviewer` escalation, per the user's standing preference).
    - No screenshots.
    - One `ng build` per phase.
    - Targeted tests only for security-critical code.
    - The baseline of 29 already-failing backend tests is not V2's responsibility; it is noted, not fixed.

## 13. After approval: execution sequence

1. **Park the kickoff work:**
   - `git switch -c kickoff-wip`
   - stage only the files listed in the session's git status (the kickoff module, models, migration, test, component, ADR 0018, and the 16 modified files)
   - commit as "WIP: ADR 0018 online project kickoff (parked)"
   - `git switch main`, then confirm the tree is clean

   Note: if the kickoff migration was applied to the dev DB, its tables stay there unused, which is harmless.
2. **Create branch `leadzaro-v2`** from `main`. All V2 work goes there, with a git checkpoint commit at the end of each phase.
3. **Documents:**
   - `LEADZARO_V2_PLAN.md` at the repo root: this plan plus the settled decisions and a checkbox list for each phase
   - `docs/leadzaro/adr/0019-leadzaro-v2-outreach-first.md` (short)
   - one line in CLAUDE.md "Authoritative documents" naming `LEADZARO_V2_PLAN.md` as the source of truth for V2
4. **Phase 0 benchmark:**
   - `server/scripts/researchBenchmark.js`, read-only, no paid APIs
   - It takes up to 100 prospect businesses from the dev DB (or a CSV of name/city/website), runs the **current** `discover()`, and records the rates for email / FB / IG / contact form / contactable and the failure kinds.
   - The baseline numbers go into the plan file.
5. **Phase 1.** Continue straight into the parts that need no API keys:
   - pg-boss, ResearchRuns, the usage ledger and budgets
   - ContactPoints with backfill
   - cheerio crawler v2, identity matching, paste-anything parser
   - Places mask, pagination and DiscoveredPlaces/SavedSearches fixes

   The search adapter is built with a disabled mode. **Manual step for the user:** create a Brave Search API key (and optionally a Serper key), then run the bake-off and the benchmark again.

**Critical files:**
- Phase 1 changes: `server/modules/sales/contactDiscoveryService.js`, `server/services/leadSearchService.js`, `server/core/jobs/background.js`, `server/core/security/safeFetch.js` (UA, robots)
- Reused: `server/modules/sales/emailSources.js`, `server/modules/sales/qualificationService.js` (merge/match), `server/modules/sales/chainFilterService.js`, `server/core/crm/searchCatalog.js`
- UI touch points kept in the existing screens: `src/app/features/sales/workspace/contact-research.component.ts`, `src/app/features/lead-search/lead-search.component.ts`

## Verification of this plan

- **Code claims:** checked against the current files (see §1–2, with file references).
- **Prices:** from Google's pricing page and Places data-fields doc, Brave's pricing reports, Meta's docs and the Claude API skill (2026-11 cache). Vendor figures marked "third-party" or "to verify" must be confirmed in the vendor accounts during Phase 1.
- **Research improvement:** proven by the Phase 0 benchmark rerun after Phase 1, not assumed.

## 14. Progress checklist

Tick items as they land. Add a one-line completion note per phase: date, commit, what was verified and what wasn't.

### Phase 0 — Baseline
- [x] Park the ADR 0018 kickoff work on branch `kickoff-wip` (commit `0dadadf`). Resume it in Phase 5.
- [x] Create branch `leadzaro-v2` from `main` (`e14ddac`)
- [x] Write `LEADZARO_V2_PLAN.md`, ADR 0019, and the CLAUDE.md pointer
- [x] Research benchmark script (`server/scripts/researchBenchmark.js`) and baseline numbers recorded below

**Baseline (current engine), 2026-12-11.**

Sample: 132 businesses:
- 120 from 6 live Places searches (Rockland: landscaper, barber, pizza; Westchester: roofer, nail salon, auto repair)
- the 12 dev-DB prospects

The sample is saved at `tmp/research-benchmark/sample-2026-12-11T17-41-38.json` (gitignored). Re-run with:

```
node server/scripts/researchBenchmark.js --sample tmp/research-benchmark/sample-2026-12-11T17-41-38.json --engine <name>
```

| Segment | Email | Facebook | Instagram | Contact form | **Contactable** |
|---|---|---|---|---|---|
| All (132) | 30% (+4% review) | 21% (+11% uncertain) | 0% | 0% | **40%** |
| With website (95) | 41% (+5%) | 28% (+16%) | 0% | 0% | **55%** |
| No website / social only (37) | 0% | 3% | 0% | 0% | **3%** |

- **Sites that didn't load: 13%.** 10 of the 12 were HTTP 403 (bot-blocking), 1 TLS error, 1 timeout.
- **Against what was already on file:** 3 of 6 emails and 6 of 7 Facebook pages were found again. Neither of the 2 emails entered by hand was found.
- **Speed:** median 374 ms per business.

### Phase 1 — Research engine v2
- [x] pg-boss job queue (in-process) + `ResearchRuns`
- [x] `ApiUsageEvents` ledger + budget guard (budgets are overridable per agency in `Organization.settings.budgets`; there is no settings screen yet, which comes with the Phase 3 admin menu)
- [x] `ContactPoints` table + backfill from Organization email/facebookUrl/socialLinks/phone
- [x] Crawler v2: cheerio, wider page selection, JSON-LD, all social links, contact forms, obfuscations, site signals, robots.txt, honest user agent. Sitemap reading is **not** done; common paths are guessed instead (/contact, /about, /privacy-policy…).
- [x] ~~Search adapter: Brave/Serper~~ replaced by the free public business list (ADR 0023)
- [x] Identity matching with confirmed/likely/possible + one-click confirm
- [x] Paste-anything parser
- [x] Places: phone in the Text Search mask, pagination ("Show more results", up to 3 pages), `SavedSearches`/`DiscoveredPlaces` + "continue" (seen markers, hide seen, "Not a fit"). The Details calls stay only for the expanded row (opening hours); the phone no longer needs one.
- [x] Existing screens show contact methods with confidence + research progress
- [x] Gate: benchmark rerun shows improvement (40% → 51% contactable, website-only; no search key yet); costs logged
- [x] ~~**User:** create a Brave Search API key~~ not needed (ADR 0023)

**Phase 1 completion note (2026-12-11).** The engine is live behind the existing screens.

What changed for the team:
- "Find email" became **Research**. It runs for every business (with or without a website), as a durable job.
- Findings are stored as ContactPoints. The lead page has a new **"Ways to reach them"** panel:
  - Theirs / Not theirs / make main
  - "Paste text"
  - "What was checked"
- The old email/Facebook fields are still filled, so outreach and kickoff work unchanged.
- Search results now include the phone. Phones are shown only to people with `leads.contact_reveal`.

Benchmark, V2 engine, no search key (same 132-business sample):

| Segment | Email | Facebook | Instagram | Contact form | **Contactable** |
|---|---|---|---|---|---|
| All | 33% | 30% | 25% | 33% | **51%** (was 40%) |
| With website | 46% | 40% | 35% | 46% | **69%** (was 55%) |
| No website | — | — | — | — | **3%** (unchanged; needs a search key) |

Known answers: email 3/6, Facebook 6/7.

Verified:
- migration up/down/up on the dev DB
- one `ng build` (passes)
- new tests: `server/tests/researchV2.test.js`, 13/13 (budget guard, per-lead access, cross-agency isolation, saved searches, usage permission, parsers, robots)
- `qualificationHandoff` 15/15
- end-to-end on the dev DB, both inline and through pg-boss: the job completed, duplicate requests reuse the run, the old fields are filled, there are no duplicates on rerun, and reject/restore/primary/paste work

Not verified:
- the UI in a browser
- web search (no key yet)
- Heroku (the pg-boss schema is created on first start)

Two failures, unrelated to V2: `leadsRegression` (dashboard 403) and `guidedWorkflow` (simulate-payment 403). Both are in code V2 doesn't touch, and they fit the known baseline of failing tests.

### Phase 2 — Opportunities, brands, AI drafts
- [x] `Brands` + send-as senders (default brand seeded per agency; CannaOS is added in Settings → Brands, not invented). *Deviation:* a brand's services and prices live on `Brand.services`, not a `ServicePlans.brandId` link. While a brand has none, the Sales kit services are used.
- [x] Deterministic site checks + PageSpeed Insights (optional key) → `Findings`
- [x] Explainable priority (`outreachPriority` in `scoring.js`)
- [x] Anthropic adapter; Haiku analysis; Sonnet multi-channel drafts; guardrails; template fallback
- [x] Gate: draft review run 2026-12-12 (`tmp/draft-review/review-2026-12-12T05-04-01-051Z.md`). The dev DB only has 15 businesses with opportunities, so the review covers 15, not 20.
  - 30 drafts, no failures, no template fallbacks, no invented prices or facts found. Both models kept hedges and flagged what to check (e.g. an existing "Order online" button, a footer crediting another agency).
  - Cost per draft: Sonnet $0.0067, Opus $0.0138, both cached. That's about $5 vs $11 a month at ~770 contacts.
  - Fixes from the review: the model's own sign-off is stripped, writing is first person, notes are short, "couldn't find your email" inside an email is flagged, page text keeps spaces between sections, and the prompts say never to comment on formatting.
  - Decision: Sonnet 5.5 for drafts (the default); Opus is one `.env` line away (`AI_DRAFT_MODEL`).
- [x] **User:** add `ANTHROPIC_API_KEY` (user key + `ANTHROPIC_WORKSPACE_ID`) and `PAGESPEED_API_KEY`. Both verified working.
- [x] **User:** draft model: Sonnet
- [ ] **User:** add the CannaOS brand (services, prices, voice, signature with postal address) in Settings → Brands

**Phase 2 completion note (2026-12-11).** Everything is built. The gate waits on an API key.

What changed for the team:
- The lead page has an **Opportunities** panel under "Ways to reach them". It shows:
  - each finding's evidence and confidence
  - Looks right / not right / restore
  - "+ Add what you noticed"
  - "Explain with AI"
  - the outreach priority with plain-language reasons
  - an "Outreach as" brand picker, shown when there is more than one brand
- Research now records findings. The automatic checks are:
  - no website
  - social only
  - didn't load
  - not https
  - no mobile viewport
  - no contact form or email
  - no online booking or ordering (by business type)
  - © year 3 or more years old
  - PageSpeed under 50

  Wording follows "couldn't find" plus the pages checked. A blocked site produces no findings.
- With AI on, research ends with one Haiku request per business. It suggests a service, a benefit and an angle for each finding, and adds up to 2 notes, each kept only if its quote is really on the homepage.
- The intro composer drafts with Sonnet when AI is on and the user has `outreach.create`. One request writes:
  - the email
  - Facebook, Instagram and contact-form versions, only for channels on file, shown with Copy buttons
  - the list of findings used

  The composer also offers Shorter / Friendlier / More direct / New version / Standard template.
- Drafts are stored in `Opportunity.drafts` with a hash of their inputs, and are reused until something changes.
- Guardrails flag the following for the person sending:
  - a price that isn't in the brand's list
  - promises or percentages
  - someone else's email address
  - more than one link, or an outside link
  - links in DMs
  - bracket placeholders

  The opt-out line is always present, and nothing is sent automatically.
- Fallback: when AI is off, over budget, declined or failing, the standard template is used and the reason is shown.
- Settings → Brands (admins only): name, website, description, voice, signature, senders, services and prices, and example messages.

Verified:
- migration up/down/up on the dev DB
- one `ng build` (passes)
- new tests: `server/tests/opportunitiesV2.test.js`, 12/12 (guardrails, checks, priority, finding access per lead and across agencies, template fallback, the stubbed AI path, brand permissions)
- `researchV2` 13/13
- `qualificationHandoff` + `crmScoring` 18/18
- on the dev DB with a stubbed model:
  - research recorded findings
  - priority reasons appear
  - the draft is stored and reused, then regenerated on adjust
  - all guardrail warnings fire
  - the budget fallback works
  - users without `outreach.create` get the template

Not verified:
- real Claude calls (no key yet; the request shape was checked against SDK 1.20 types)
- PageSpeed (no key)
- the UI in a browser

The `lead-search.component.scss` budget warning (39 bytes) comes from a file unchanged since before V2.

### Phase 3 — Simplified app
- [x] Outreach session mode (`/app/session`, API `/api/v1/sales/session*`, `outreach.create`):
  - ready businesses one at a time, best first by `outreachPriority`
  - a 20-minute claim (`Opportunities.claimedByUserId` / `claimedUntil`), released on skip or when leaving
  - email through the composer (AI draft)
  - Facebook / Instagram / contact form: copy & open (`m.me`, `ig.me` links), then "I sent it" records the outcome with that channel
  - Skip (S), Not a fit (X), Needs research (R)
- [x] Navigation: Today / Find / Outreach / Inbox (+ Leads, Clients, admin pages) per role; "My Work" renamed Today everywhere it shows
- [x] Today: "Outreach session — N ready · Start" card for sales and admin
- [ ] *Deferred (lean scope, 2026-12-14):* stored `outreachState` field. The derived `lifecycleOf()` plus the session's own rules (no outbound activity yet, has a reachable contact point) cover it for now. Revisit with Phase 4, when replies change the state.
- [x] *Done 2026-12-14:* ⌘K / Ctrl K quick find (and "Find a business" at the top of the sidebar): name, town, category, phone or email; arrow keys + Enter open the business. Uses the business list endpoint, so `leads.read` applies server-side.
- [ ] *Deferred:* Business drawer. The existing lead page (`/app/leads/:id`) is the business view, linked from the session.
- [x] *Done 2026-12-15 (ADR 0021), in place of the Review queue:* one path from Find to Reach out.
  - "Add to outreach" (one row or many) starts research. Each row shows Researching → Ready (with the ways to reach) or Needs a contact.
  - Needs a contact gets an inline paste-anything box, plus "Not a fit".
  - A strip counts the states and links to Start reaching out.
  - The Businesses list filters by the same states. Reach out's empty state links to the ones that need a contact.
  - A business sent back from Reach out returns with "Back to Reach out" once it has a contact.
  - The separate Research mode is now only for people who don't reach out. Their 5-step qualify flow is unchanged.
  - `outreachPath.test.js`: 9 tests.

**Phase 3 completion note (2026-12-14, lean).**

Done:
- Migration `20261214120001-outreach-session-claims`, applied to the dev DB.
- `ng build` passes once (only the old scss budget warning).
- Smoke run on the dev DB:
  - 5 ready businesses ranked, with their reasons
  - the top one claimed
  - skip moves to the next and releases the first

Not verified: the session screen in a browser, and Facebook/Instagram deep links on real profiles.

Note: the session only offers businesses assigned to the user or to nobody. On the dev data every lead is assigned, so each person sees only their own.

Added channels: `facebook`, `instagram`, `contact_form` (pipeline `CHANNELS`, outcome type map).

### Phase 4 — Inbox & follow-ups
- [x] Gmail reply sync (`server/modules/inbox/gmailSyncService.js`):
  - **Permission:** `gmail.readonly` is requested on connect; Settings asks existing connections to reconnect once.
  - **Schedule:** the pg-boss cron runs every 5 minutes, plus "Check for replies" in the Inbox. It uses history.list and catches up the last 14 days when history is missing.
  - **Matching:** by the Gmail thread of an email we sent, else by a sender address on file for a business we contacted. Other mail is never stored.
  - **Bounces:** the activity is marked bounced, the contact point is marked bounced, and the address is suppressed.
  - **Answers in the same thread:** sent emails store `providerThreadId`. Replies keep the `Message-ID` and are sent with `In-Reply-To` and the `threadId`.
- [x] `SuppressionEntries` (email / domain / phone / business), checked before every email send. An opt-out reply ("no thanks", "remove me"…) suppresses the address, marks the business do-not-contact on all its deals and clears its follow-ups.
- [x] Reply intent (Haiku, with word rules as fallback and as an opt-out safety net):
  - interested / pricing / examples / question / not interested / has provider / later / out of office / wrong contact / unsubscribe
  - each reply gets a one-line summary and a suggested next step
  - "later" with a date moves the follow-up to that date
  - out-of-office replies don't count as a reply
- [x] Suggested reply (Sonnet, on demand, checked for prices, promises and links), shown in the Inbox thread panel with the composer. "Conversations" is renamed Inbox.
- [x] *Done 2026-12-14 (one default cadence, not per brand yet; see "Follow-up cadence and sending pace" below):* cadence engine with AI-drafted follow-ups. Originally deferred: Follow-ups still use the existing next-step scheduling (the composer sets a follow-up date; "Follow-up due" queues in Today and the Inbox), and the stop rules above apply. Manual-channel replies are logged with the existing outcome flow; it now accepts facebook, instagram and contact_form.

**Phase 4 completion note (2026-12-14, lean).**

Done:
- Migration `20261215120001-inbox-sync-suppression`, applied to the dev DB.
- `ng build` passes.
- Dev-DB smoke with a fake Gmail message, no AI:
  - a reply in our thread is stored with the quoted text cut and its Message-ID kept
  - the deal moves to "needs reply"
  - a duplicate is ignored
  - mail from an unknown sender is not stored
- Send-path tests (`guidedWorkflow`, `qualificationHandoff`): 26/27 pass. The one failure, simulate-payment returning 403, comes from the environment: the dev `.env` has a real Stripe key, so the adapter is not in mock mode. Not caused by V2.

Not verified:
- real Gmail sync (it needs the reconnect below)
- the Inbox UI in a browser

**User steps:**
1. Google Cloud Console → OAuth consent screen. Check that the user type is **Internal**, and add the `…/auth/gmail.readonly` scope under Data access.
2. Each person: Settings → My account → Reconnect Gmail.

### Phase 5 — Conversion & learning
- [x] Merged the `kickoff-wip` branch (ADR 0018). Two conflicts (model registry, service imports) were resolved by keeping both sides. Migration applied; `kickoff.test.js` passes 27/27.
  - "Ready to start? Create a next-steps link" in the Inbox thread panel (`payments.create`): a personal kickoff link where they send their details and materials and pay the first month. It works once and expires.
  - The link needs `KICKOFF_SITE_URL`: the marketing site's `/get-started/` page. Until that is set it stays off and says so.
- [x] Outreach funnel (`GET /sales/reports/funnel`, `sales.view_team` or `dashboard.view`), at the top of Reports. Admins now have a Reports menu item.
  - Unique businesses first contacted in 7/30/90/365 days, then replied, interested and clients.
  - Broken down by first channel, industry, brand and the person who reached out.
  - Shows messages sent, and AI/search spend in total, per reply and per client.
- [x] Learning loop: on a sent message that got a reply, a manager (`workspace.manage`) clicks "save as an example". It is stored first in the brand's examples, without the signature, keeping 10. AI drafts read the newest 4.
- [ ] *Deferred:* portfolio matching (no portfolio data yet).
- [x] *Done 2026-12-14:* the shareable audit (`/audit/:token`) is now a **free online review** built from what research saw: the latest research run (crawl + PageSpeed) and the findings, in plain language for the owner. It shows "What could bring you more customers" (only findings a person confirmed, or automatic ones that are confirmed or likely) and "What's working" (only what the crawl saw), from the brand and the person who made it, never "Leadzaro". Businesses never researched fall back to the old rule-based check. In Reach out, "+ Free review link to share" makes it and adds one line with the link before the sign-off of the email and the Facebook/Instagram/form messages (still editable); it can also be made and copied and from the business page, including for businesses without a website.

**Phase 5 completion note (2026-12-14, lean).**

Done:
- `ng build` passes.
- Funnel SQL smoke on the dev DB: 5 contacted, 1 replied, 1 client; $0.33 AI spend.
- Kickoff + guided-workflow tests: 39/39 pass. The test setup now forces `STRIPE_PROVIDER=mock`, so tests never reach a real Stripe account even when `.env` says `live`. This fixed the simulate-payment failure.

Not verified: the funnel, next-steps and example buttons in a browser.

### Flow and design pass (2026-12-14, after first real use)

User feedback: the AI wasn't visible, the session page had too much information, and the flow wasn't smooth.

- [x] **Outreach session redesigned** as one focused card:
  - **Who:** name, type, place, links.
  - **Why reach out:** up to 3 plain reasons.
  - **Reach them by:** only the channels that exist.
  - **Message:** tabs only for those channels, starting with the best one. A clear "Written by AI" badge with Shorter / Friendlier / More direct / New version. One main button per channel.
  - Skip / Needs research / Not a fit are proper buttons under the content.
  - Evidence and edits stay on the full lead page.
  - The session fetches the AI draft itself and passes it to a compact composer. A copy saved in the browser can no longer hide the AI.
- [x] **Lead page composer:** restoring unsent edits still loads the AI details (badge, evidence, other channels).
- [x] **AI wording:** drafts are written for a busy owner, with no technical terms (viewport, SSL, PageSpeed…). Draft `VERSION` 2 rewrites the cached drafts.
- [x] **Today (sales):** one main button in order: replies (Inbox) → follow-ups → outreach session → pick up → caught up (Find). Reply rows open the conversation in the Inbox (`?open=<id>`).
- [x] **Inbox:** the channel status strip is replaced by a warning shown only when Gmail isn't connected. Facebook and Instagram messages are named in the thread summaries.
- [x] **Admin sidebar:** daily pages first; All leads / Team work / Dashboard / Reports / Domains are under "Manage".

### Task-first UI (2026-12-14, ADR 0020)

User feedback: unclear where to go, too many decisions, and a heavy feel. The changes are UI only.

- [x] **Sidebar = the workflow.** The steps are numbered with live counts: 1 Find businesses · 2 Reach out · 3 Replies · 4 Follow-ups. Then Records (Businesses, Clients, Numbers) and Manage (admins only). Outreach and admin share one menu.
- [x] **Today = "Up next" plus the day's lanes** in priority order: replies → follow-ups → reach out → approvals → find more. Each lane has one button.
- [x] **Follow-ups page** (`/app/follow-ups`) holds the detailed lists (overdue, today, payments, meetings, closing, gone quiet) and one Start button.
- [x] **Replies run one at a time.** The first waiting reply opens with an AI suggestion; after sending, the next one opens ("Reply 2 of 5").
- [x] **Reach out** has a progress bar. Find points on to Reach out after saving.
- [x] **New visual system:** light, neutral, one accent; quiet secondary buttons; shared `.lane` and `.runbar` patterns.
- [x] "Leads" renamed to **Businesses**, and page titles match the steps.

### Follow-up cadence and sending pace (2026-12-14)

Goal: follow-ups no longer depend on someone remembering to pick a date, and sending volume stays safe for a mailbox.

- [x] **Cadence** (`server/modules/sales/cadenceService.js`): intro → nudge after 4 days → try another channel after 4 more → last follow-up after 7 more → parked in nurture for 90 days ("No reply after N messages — try again"). It counts outbound touches (email, Facebook, Instagram, contact form, calls with no answer or voicemail) since their last real reply; an out-of-office doesn't count as a reply. A date the person picks wins; once they have written back, a later date already set ("get back to me in March") is kept. It stops on a reply, DNC, won or lost.
- [x] **AI follow-ups:** `POST /leads/:id/draft-follow-up` (`outreach.create`). Sonnet writes the step's message, using what was already sent; the "try another way" step suggests a channel not used yet. Email follow-ups continue the first email's Gmail thread. Same guardrails and cache as intros; template fallback when AI is off.
- [x] **Follow-ups run one at a time** (`/app/follow-ups/run`): overdue first, then today's. Each card shows the step, the last message and when it went out; actions are Send / Skip / Snooze a week (W) / They replied / Not interested (X).
- [x] **Sending pace:** at most `COLD_EMAIL_DAILY_LIMIT` (default 40) first-contact and follow-up emails per person in any 24 hours. The server enforces it (429 `daily_limit`); replies to people who wrote back are exempt. Reach out shows "N of 40 emails today".
- [x] **Tests can't send email:** the jest setup forces the console email provider and blanks SMTP, Gmail OAuth and Twilio settings. `cadenceV2.test.js`: 8 tests. Full suite: 619 pass, 29 fail (the same 29 known failures).

### One reason per message (2026-12-20, ADR 0022)

User feedback: the AI chose its own reasoning, usually technical and about load times.

- [x] **Load speed is background only** (reasons, AI, ranking, free review) until a person confirms it.
- [x] **Reason picker** in Reach out, Follow-ups and the business page: found in research, angles for the type of business, or your own words. Picking one rewrites every message around it.
- [x] **The app picks the starting reason** with fixed rules; the AI only words it. Follow-ups start on a reason not used yet.
- [x] `outreachReasons.test.js`: 11 tests. Checked in a browser on a throwaway database, including phone width, with email off.

### Public business list instead of web search (2026-12-20, ADR 0023)

User request: no cost, within terms, and contact details found before go-live rather than searched for by hand. Wherever this plan mentions Brave or Serper, this section replaces it.

- [x] **Free list (Overture Maps)** copied by map area the first time it's searched, in a separate process; refreshed weekly, size capped.
- [x] **Research uses it for what's missing:** Facebook, Instagram, email, or a website Google doesn't list. Findings are "likely" or "possible", never "confirmed".
- [x] **Reach out asks "Is this theirs?"** on the spot: "Yes, use it" makes it the contact, "Not theirs" removes it for good.
- [x] **"Find their page"** (Google search in the person's browser, then paste) in Find, Reach out and the business page.
- [x] **Nightly catch-up** for open businesses with no way to reach them.
- [x] `openPlaces.test.js`. Checked in a browser on a throwaway database, including phone width, with email off.

### First live day: "Too many requests" (2026-12-20)

The API allowed 200 requests per 15 minutes for each internet address, so the whole office shared one allowance. Emailing a business takes about 14 requests, so it ran out after 14 emails, and the app then signed people out. All 14 emails were sent.

- [x] **Limits are per person** (300 a minute), not per office. Requests that aren't signed in stay limited by address (200 a minute). Sign-in keeps its own limit of 20 per 15 minutes.
- [x] **Being busy no longer signs anyone out.** Only an ended session does, and requests that expire together renew it once.
- [x] `requestLimits.test.js` and `auth.interceptor.spec.ts`.
- [x] **The next-steps link failed live**, because `KICKOFF_SITE_URL` isn't set. Replies now offers "Create a payment link" instead while it's off.
- [ ] **User:** publish the new `/get-started/` kickoff page on the marketing site. The live page is still the older contact form, so only set `KICKOFF_SITE_URL` (to `https://www.theofficialwebsiteguys.com`) after that.

### Phase 6 — Optional (only if the data justifies it)
- [ ] Playwright rendering · paid verification at discovery · Meta inbound sync · Gmail Pub/Sub · website previews · separate sending domain

### Completion notes
_(one line per phase)_
