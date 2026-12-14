# ADR 0018 — The online project kickoff (/get-started/ on the marketing site)

Status: Proposed (2026-10-28). Builds on ADR 0011 (sales workflow and Stripe),
ADR 0013 (client accounts) and ADR 0016 (closing approval); changes none of them.

## Context

After talking with a lead, TWG wants to send them a page where the
conversation turns into a real project: they share their business details and
materials, pay the first month of the $99/month website service, and get a
clear confirmation of what was received and what happens next — without
creating an account.

The marketing site (`platform-frontend`, a separate Angular app on static
hosting) has no backend of its own. Leadzaro already has everything the
durable side needs: Stripe Checkout through `PaymentLinkRequest`, an
idempotent webhook ledger, `SalesPayment` as the one record of money received,
the closing-approval flow, the sale → client handoff, private file storage
with signed links, and notifications.

## Decision

1. **Leadzaro owns the kickoff; the marketing site only presents it.** A new
   `modules/kickoff` adds three tables (`ProjectKickoffs`,
   `ProjectKickoffAccessTokens`, `ProjectKickoffAssets`) and a public API at
   `/api/v1/public/kickoffs`. Submitting the intake creates (or, for a
   personalized invitation, fills in) the prospect Organization, its Contact
   and an Opportunity in the normal pipeline — a kickoff is a sales lead like
   any other.

2. **Payment reuses the ADR 0011 pipeline unchanged.** Each checkout attempt
   is a `checkout_session` `PaymentLinkRequest` bound to the kickoff's own
   Stripe customer. The webhook handlers, the `SalesPayment` ledger and
   duplicate suppression apply exactly as for a salesperson's checkout. The
   price is the active service plan named by `KICKOFF_SERVICE_PLAN_KEY`,
   checked against Stripe's own price record (monthly, same amount and
   currency) before any session is created — never a value from the browser.

3. **Payment status is derived, never pushed.** `kickoffPaymentSync` computes
   the kickoff's payment status from the facts (an initial `SalesPayment`
   means paid; otherwise the kickoff's current request decides) and is called
   from the payment pipeline, from the client's page and from the team's view.
   Out-of-order or missed webhooks converge on the same answer, a kickoff never
   goes back from paid, and the client's page asks Stripe directly (throttled)
   while a payment is pending. A redirect back from Stripe is never treated as
   proof of payment.

4. **One open checkout per kickoff — and per deal.** Starting checkout takes a
   short row lock only to decide: hand back an open session with time left
   (repeated clicks, cancel and come back), answer `busy` while another click
   is still setting one up, or reserve a new request (`creating`). Stripe is
   called with no lock held, so a slow Stripe never stalls webhook updates. A
   new session is created only after the previous one is confirmed expired at
   Stripe; if it was just completed in another tab, no new session is made and
   the payment is recorded instead. A paid or processing kickoff, or a deal
   that already has another open payment link (e.g. one a salesperson sent),
   never gets a new checkout. (Pre-implementation review: H1, M1, M3.)

5. **Payment and project work are separate statuses.** `paymentStatus`
   (not_started / checkout_open / processing / paid / failed) is set only by
   payment facts. `workStatus` (intake / ready_for_review / in_review /
   in_progress) moves to "ready for review" when payment is confirmed and
   otherwise only when a person changes it. Nothing tells the client work has
   started until someone says so.

6. **Client access without an account.** A random 256-bit token, stored only
   as a SHA-256 hash, sent in the `X-Kickoff-Token` header (never a cookie,
   never put in a URL by the app). Each issued link is its own row — the
   browser's, the confirmation email's, a recovery email's — so issuing one
   never signs out another. Tokens expire (`KICKOFF_ACCESS_TTL_DAYS`); a new
   one can be requested by email, and the response never says whether the
   email matched. Every public route resolves the kickoff from the token
   alone; a kickoff id from the client is never trusted.

7. **Personalized invitations** are opaque, one-time, expiring tokens created
   from the lead (`payments.create`), stored as a hash. They pre-fill the
   lead's details and mark the first conversation as done; nothing personal or
   price-related is in the URL. The generic `/get-started/` keeps working
   without one and never claims a conversation took place.

8. **Self-serve sales go to approval.** A paid kickoff with no salesperson is
   submitted for closing approval by the system user, with a note. Approval
   still decides (ADR 0016); this only puts it in front of an approver. When a
   salesperson is assigned, the existing "payment confirmed — submit the sale"
   notice applies instead.

9. **Notices go once.** The internal notice (members holding
   `sales.approve_close`, plus the lead's salesperson and the inviter — no
   hard-coded addresses) and the client's confirmation email are each claimed
   with a conditional update before sending. A failed SMTP send is released
   for the next sync to retry. Client email honors `SALES_EMAIL_TEST_REDIRECT`
   (ADR 0014), and development uses the console adapter.

10. **Uploads.** Stored through the existing `StorageProvider` under
    `kickoffs/<id>/`, private, served to the team only through signed links.
    The server decides the type from the extension (checking byte signatures
    for formats a signed link can show inline), limits size (20 MB), count (40)
    and total (300 MB), and writes the row only after storage accepted the
    bytes.

11. **CORS and limits.** Only the kickoff path accepts the marketing site's
    origins (`KICKOFF_SITE_URL` plus `KICKOFF_ALLOWED_ORIGINS`), without
    credentials. Its router is mounted before the general API limiter — a
    confirmation page polls for payment — so it has its own per-IP ceiling,
    plus per-IP limits for starting a kickoff and requesting a link, and
    per-kickoff limits keyed only after the token is verified (an invented
    token never gets a budget of its own). The browser's submission key, which
    lets a lost save be retried, is stored hashed and honored only briefly and
    only for the same contact email.

12. **Into onboarding.** The kickoff fills blanks in the sale → client handoff
    (requirements, still-missing items, social links, checklist) and appears
    on the lead (Kickoff tab) and on the onboarding page.

## Consequences

- No new external dependency; production needs `KICKOFF_SITE_URL`, the
  allowed origins, the service plan mapped to a live Stripe price, a real
  storage provider and SMTP before the page can take real clients.
- Kickoff files live on the kickoff, not yet in the client's Media tab;
  copying them into client `File` rows at conversion is a follow-up.
- The kickoff record is visible to agency employees with `leads.read` or
  `clients.onboard`; it is never visible to client memberships.
- Business terms not yet decided (cancellation, refunds, minimum term,
  ownership, what "standard domain" and "light updates" cover) are not stated
  anywhere in the client-facing copy.
