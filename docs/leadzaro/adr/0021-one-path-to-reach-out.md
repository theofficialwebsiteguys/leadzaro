# ADR 0021 — One path from Find to Reach out

Status: Accepted (2026-12-15). It extends ADR 0019, ADR 0020 and plan §4 (`LEADZARO_V2_PLAN.md`). It replaces the plan's deferred "Review queue" item for people who reach out themselves.

## Context

After using V2, the owner reported that the slow part is getting from search results to the outreach list. Saving a business only added it to Leads, and checking it meant opening its page somewhere else. The same work could also be done in several places:

- the per-row "Research" and bulk "Find emails" buttons in Find
- "Save", then "Open" or "Qualify"
- the separate Research mode, with its 5-step qualify flow and "Add a business"
- the business page's contact research

When research found no way to reach a business, it dropped out of view. A business that Reach out sent back with "Needs research" also left the sales lists, and came back only through the qualifier flow.

The server side already did the right thing: saving a business starts research on its own, and the Reach out queue takes any business with a reachable contact.

## Decision

1. **One action in Find: "Add to outreach"**, for a single row or for the selected rows. Research runs automatically. The pre-add "Research" and "Find emails" buttons are gone.
2. **Each added row shows where it stands, live:**
   - *Researching…*
   - *Ready · Email · Facebook*
   - *Needs a contact*, with an inline "Add contact" box. You paste anything (an email, a page address, an About section) and Leadzaro keeps what it can use. The box also offers "Not a fit" and "Later".

   A strip above the results counts these states and leads to **Start reaching out**.
3. **The same rules in every place.** `sessionService.outreachSql` and `outreachStates` define:
   - *researching*: research is running
   - *ready*: not contacted, an open stage, in sales, and at least one active email, Facebook, Instagram or contact-form contact point
   - *needs a contact*: none of those, or sent back from Reach out
   - *contacted*: an outbound touch exists

   Find (through `contact-status`), the Businesses list (the `contact=` filter and each row's `outreach`) and Reach out's empty state (`needsContact`) all use them.
4. **Businesses is the "view all" list.** Its status filter offers:
   - Ready to reach out
   - Needs a contact
   - Researching
   - Contacted
   - No email yet (the older filter)

   Rows that need a contact open the business page, where contacts are added.
5. **Sent back → back again.** A business that Reach out marked "Needs research" appears under Needs a contact. Once it has a contact, the business page (or Find) offers **Back to Reach out**, through `POST /sales/session/:id/back-to-outreach`. Rules for that endpoint:
   - It needs `outreach.create`.
   - The business must be in the same agency, and must be mine, unclaimed, or the user must have `leads.assign`.
   - The business must be waiting on research and have a contact.
   - It restores the earlier status: handed to sales by a qualifier, or added straight to sales.
6. **No separate Research mode for people who reach out.** The qualifying mode remains only for people who research and hand off, without `outreach.send`. Their 5-step flow is unchanged, and the `/app/qualify` routes still work.

## Consequences

- Getting a business into outreach takes one click, and nothing silently disappears.
- There are no new tables or columns. The state is derived, and stored `outreachState` stays deferred.
- Permissions are enforced on the server: the new endpoint checks permission, agency and ownership, and the list and status reads keep their existing permissions.
- Tests: `outreachPath.test.js` (9 tests).
