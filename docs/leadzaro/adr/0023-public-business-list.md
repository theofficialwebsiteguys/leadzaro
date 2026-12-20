# ADR 0023 — A free public business list instead of paid web search

Status: Accepted (2026-12-20). It replaces the web search step of ADR 0019's research engine.

## Context

Research needs a source beyond a business's own website, because the best leads often have no website and many sites show no email or Facebook page. ADR 0019 planned paid web search (Brave or Serper) for this. Two problems ended that plan:

- **Brave's terms** forbid keeping results beyond temporary storage. Leadzaro has to store a contact to use it.
- It needs a card on file, and costs grow with use.

The owner asked for a way with no cost that stays within terms, and wanted it before V2 goes live so nobody spends time looking up contact details.

## Decision

Use the places data of the **Overture Maps Foundation**: an open monthly list of businesses with phone, website, social pages and emails. Its licences (CDLA-Permissive-2.0, and Apache-2.0 for the Foursquare part) allow storing it and commercial use.

1. **Our own copy, loaded by area.** The map is split into squares a quarter degree wide. A square is copied into `OpenPlaces` the first time a search or a business falls in it. Only entries with a social page or email are kept. Find starts the load as soon as results appear.
2. **A separate process does the loading** (`openPlacesLoader.js`), with a small memory limit and only the database settings in its environment. The web app never waits on it, and one load runs at a time.
3. **Size is capped** at 600,000 entries (about 320 MB; `OPEN_PLACES_MAX_ROWS`). The squares unused for longest go first. Weekly, squares unused for 90 days are dropped and the rest move to the newest release.
4. **Matching never says "confirmed"** (`openPlacesMatch.js`):
   - *likely*: the same phone number and a similar name, the same name at the same spot, or exactly the same name in the same town.
   - *possible*: the same phone number under another name nearby, or a partly matching name next door.
5. **The list only fills gaps.** It never replaces what a person entered, what their website shows, or brings back something marked "not theirs".
6. **A person says yes before anything is used.** Findings from the list are never the main contact, never copied to the business record and never a recipient until someone presses "Yes, use it". Reach out asks on the spot.
7. **A website Google doesn't list** is read like any other, one level less certain, and "no website" is then not claimed.
8. **For the rest, "Find their page"** opens an ordinary Google search in the person's own browser. They paste back a link or text, which is read and saved. Leadzaro does not fetch search results, Facebook or Instagram.
9. **A nightly catch-up** looks again for open businesses with no way to reach them: up to 60 a night, each at most once a month.

## Measured (2026-12-20)

- 187 live Google results in Rockland and Westchester: the list had a social page for 54% of businesses with no website and an email for 22%.
- 88 live trade results through the finished code: 40 confident matches, nearly all on phone number and name, and 2 doubtful ones. Wrong matches seen along the way (a junk phone number, a mall named in a tenant's listing) led to the rules above.
- Loading: 6 to 7 seconds for a suburban square; 51 seconds and 159 MB of memory for four New York City squares at once (a development machine).

## Consequences

- No search key, card, quota or per-lookup cost. `SEARCH_PROVIDER`, `BRAVE_SEARCH_API_KEY` and `SERPER_API_KEY` are gone.
- Nothing about our businesses is sent anywhere; only public files are downloaded.
- The list can be out of date, and about half of businesses aren't on it with contact details. That is why a person confirms, and why "Find their page" exists.
- The credit to Overture and Foursquare is shown in Settings → Integrations and must stay.
- Migration `20261220120001-open-places` only adds tables. They hold no customer data and can be emptied at any time.

## Alternatives considered

- **Brave or Serper search:** terms or cost, as above.
- **Google Places details:** has no email or social links.
- **A paid email finder:** charges per lookup and is weak on small local businesses.
- **Reading the files with DuckDB:** needed 643 MB of memory, more than the server has.
