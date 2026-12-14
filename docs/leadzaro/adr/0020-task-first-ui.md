# ADR 0020 — Task-first UI: numbered work steps, one thing at a time

Status: Accepted (2026-12-14). It extends ADR 0019 and plan §4 (`LEADZARO_V2_PLAN.md`). The change is UI only: there are no API, data or permission changes.

## Context

After first real use, the owner reported three problems:

- It was unclear where to go to get anything done.
- The screens asked for too many decisions.
- The look felt heavy.

The causes in the UI were:

- **Too many entry points.** The same work could be started from Today, the session, the Inbox, the work screen and the lead page.
- **Too many choices on Today.** It showed ten queue chips side by side.
- **Two competing main buttons.**
- **A menu with no order to it.** Nothing showed which step comes first.

## Decision

1. **The navigation is the workflow.** The sidebar lists the outreach steps in order, numbered, with live counts:

   1. Find businesses
   2. Reach out
   3. Replies
   4. Follow-ups

   Below them sit **Records** (Businesses, Clients, Numbers) and, for admins only, **Manage** (Team work, Dashboard, Domains). Outreach and admin share one menu, so the "Working as" switch only appears for genuinely different kinds of work (Research, Onboarding).
2. **Today is a launcher, not a report.** It has two parts:
   - One "Up next" card with one button.
   - The day's work as numbered lanes, in a fixed priority: replies → follow-ups → reach out → approvals → find more. Each lane shows a count and one button.

   The detailed lists move to **Follow-ups** (`/app/follow-ups`, the same component with a different view).
3. **Every step runs one item at a time.**
   - **Reach out:** the session, now with a progress bar.
   - **Replies:** opens the first waiting reply with an AI-suggested answer. After sending, the next one opens.
   - **Follow-ups:** goes through the due list on the existing guided work screen.
4. **A calm visual system.**
   - Light sidebar, neutral greys and one indigo accent.
   - One solid button per area marks the action; outline and ghost buttons are quiet alternatives.
   - Shared `.lane` and `.runbar` patterns.
5. **Counts come from the existing endpoints** (`/session`, `/conversations`, `/queue`) through `NavCountsService`. The server's permission checks still apply; a count someone can't read is hidden.

## Consequences

- No functionality was removed. Every list, the lead page, templates, kickoff, payments and the guided work screen are still reachable.
- The lead page is the record. It is opened from lists, not used as a workplace.
- The sidebar makes three small GETs on navigation, at most every 20 s, plus one round every 2 minutes.
