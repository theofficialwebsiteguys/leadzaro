# ADR 0022 — One reason per message, picked by a person

Status: Accepted (2026-12-20). It extends ADR 0019 (findings and AI drafts) and ADR 0021.

## Context

The owner reported that AI messages choose their own reasoning, and that it is usually technical and about load times. Load times differ by device and connection, so they are a weak and sometimes wrong thing to open with. The owner asked for two things: to type the reason and have the message written from it, or to pick from several reasons that came out of the research.

The cause was in our design, not the wording. The AI received every finding, including the PageSpeed score, and chose for itself. For some businesses the speed score was the only automatic finding, so it always became the pitch.

## Decision

1. **Load speed is background information.** An unconfirmed `slow_mobile` finding stays on file. It is not offered as a reason, sent to the AI, counted in the outreach ranking or shown in the free online review. If a person presses "Looks right" on it, it becomes a normal finding.
2. **Every message has one reason.** The AI receives only that reason (`mainReason`), never the other findings, and is told not to bring up anything else. It words the reason; it doesn't choose it.
3. **Three kinds of reason** (`server/modules/sales/reasonService.js`):
   - **Found:** what research or a teammate saw at this business. Its hedge is kept ("couldn't find online booking").
   - **Idea:** a topic that suits the type of business, such as catering requests for a restaurant or quote requests for a roofer. It is never stated as a fact about the business.
   - **Own:** the salesperson's words, saved as the deal's `outreachReason`.
4. **The app picks the starting reason with fixed rules** and shows which one it used. Order: the saved note, what teammates noticed, automatic checks, AI notes, then ideas. A site that failed to load once is offered, but never picked automatically.
5. **Follow-ups start on a reason not used yet.** A reason typed for a follow-up belongs to that follow-up only. The closing note has no reason.
6. **AI notes from the homepage** are now up to four non-technical things the owner would recognise, each with a title and a quote that must be on the page.
7. **A check flags speed talk** in a draft, unless the chosen reason is about speed.

The choice is stored in `Opportunity.drafts` (JSONB), so there is no migration. The last few drafts are kept, so going back to an earlier reason is instant and free.

## Permissions

`GET /sales/leads/:id/reasons` needs `outreach.read`. Changing the reason needs `outreach.create`, and writing your own for a first message also needs `leads.update`. All are enforced on the server.

## Consequences

- Businesses whose only finding was speed rank lower and get an idea for their type of business instead.
- Stored AI drafts from before this change are rewritten the next time they are opened.
- Businesses researched earlier keep their old AI notes until they are researched again.
- On a business page, the Email button opens the written intro when nobody has been in touch yet. Before, it opened a blank message.
