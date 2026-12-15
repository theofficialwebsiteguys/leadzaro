import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { OrganizationContextService } from '../../core/services/organization-context.service';
import { Lead, LeadSearchResult, PlaceDetails, SearchCategory, SearchOptions, SearchPreset, SearchTerritory } from '../../core/models/lead.model';
import { LeadService } from '../../core/services/lead.service';
import { SalesService, actionKey } from '../../core/services/sales.service';
import { SettingsService } from '../../core/services/settings.service';
import { ContactResearch, DISCOVERY_LABELS, DISCOVERY_TONES, DiscoveryStatus, OutreachState, PossibleDuplicate, SavedSearch, facebookSearchUrl } from '../../core/models/sales.model';

const WAY_LABELS: Record<string, string> = { email: 'Email', facebook: 'Facebook', instagram: 'Instagram', contact_form: 'Contact form' };
import { IconComponent } from '../../shared/icon/icon.component';
import { GoogleSearchComponent } from '../../shared/google-search/google-search.component';
import { DialogComponent } from '../../shared/dialog/dialog.component';
import { LeadMapComponent, MapPoint } from './lead-map.component';
import { LeadSearchStateService, RowDiscovery, SearchSelection } from './lead-search-state.service';

const DEMO_STORAGE_KEY = 'lz_demo_mode';
const LAST_SEARCH_KEY = 'lz.leadSearch.last';

function emptySelection(): SearchSelection {
  return {
    categories: [], subcategories: [], keywords: '', locationType: 'territory', territory: '', location: '', wholeArea: false, radius: 10, minRating: '', minReviews: '',
  };
}

function readStorage(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeStorage(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
}

/**
 * Find businesses (ADR 0014): choose business types and an area, press
 * “Find businesses”, review the results, save the promising ones and find
 * their email. Nothing is searched, saved or sent automatically.
 */
@Component({
  selector: 'app-lead-search',
  standalone: true,
  imports: [GoogleSearchComponent, FormsModule, IconComponent, DialogComponent, RouterLink, LeadMapComponent],
  templateUrl: './lead-search.component.html',
  styleUrl: './lead-search.component.scss',
})
export class LeadSearchComponent implements OnInit, OnDestroy {
  private readonly leadService = inject(LeadService);
  private readonly sales = inject(SalesService);
  private readonly settings = inject(SettingsService);
  private readonly router = inject(Router);
  private readonly org = inject(OrganizationContextService);
  /** Saved results that are research drafts — they open in the qualification workspace (ADR 0016). */
  readonly drafts = signal<Set<string>>(new Set());
  readonly canOpenLeads = computed(() => this.org.hasPermission('leads.read'));
  private readonly state = inject(LeadSearchStateService);

  readonly options = signal<SearchOptions | null>(null);
  readonly optionsError = signal('');
  readonly sel = signal<SearchSelection>(emptySelection());
  readonly showMoreOptions = signal(false);
  readonly lastSearch = signal<SearchSelection | null>(null);

  readonly results = signal<LeadSearchResult | null>(null);
  readonly loading = signal(false);
  readonly searched = signal(false);
  readonly searchError = signal('');
  readonly showExisting = signal(false);
  readonly noWebsiteOnly = signal(false);
  /** Leave out businesses seen in an earlier search or set aside as not a fit (V2). */
  readonly hideSeen = signal(false);
  /** Pages of Google results per search (1–3); "Show more" asks for the next. */
  readonly depth = signal(1);
  readonly savedSearches = signal<SavedSearch[]>([]);
  readonly activeSavedSearch = signal<string | null>(null);
  readonly selected = signal<Set<string>>(new Set());

  /** Search result id → the lead it became (or already was). */
  readonly opportunityFor = signal<Record<string, string>>({});
  /** Businesses saved from these results: once there are some, Find points on to Reach out (ADR 0020). */
  savedCount(): number { return Object.keys(this.opportunityFor()).length; }
  readonly discoveries = signal<Record<string, RowDiscovery>>({});
  readonly savedContact = signal<Record<string, ContactResearch | null>>({});
  readonly needsReview = signal<Record<string, PossibleDuplicate[]>>({});
  readonly review = signal<{ lead: Lead; duplicates: PossibleDuplicate[] } | null>(null);
  readonly saving = signal<Set<string>>(new Set());
  readonly saveErrors = signal<Record<string, string>>({});
  readonly bulkBusy = signal<'save' | null>(null);
  readonly bulkNotice = signal('');
  /** The inline "add a way to reach them" box for an added business research couldn't reach (ADR 0021). */
  readonly fixOpen = signal<string | null>(null);
  readonly fixText = signal('');
  readonly fixBusy = signal(false);
  readonly fixMsg = signal('');

  /** Businesses added from these results, by where they stand on the way to Reach out. */
  readonly added = computed(() => {
    const out = { total: 0, researching: 0, ready: 0, needs: 0 };
    for (const lead of this.items()) {
      const st = this.outreachOf(lead);
      if (!st) continue;
      out.total += 1;
      if (st.state === 'researching') out.researching += 1;
      else if (st.state === 'ready') out.ready += 1;
      else if (st.state === 'needs_contact' || st.state === 'sent_back') out.needs += 1;
    }
    return out;
  });

  readonly expandedId = signal<string | null>(null);
  readonly details = signal<Record<string, PlaceDetails | 'loading' | 'error'>>({});
  readonly showMap = signal(false);
  readonly demoMode = signal(readStorage(DEMO_STORAGE_KEY) === 'true');
  readonly revealingPhone = signal<Set<string>>(new Set());
  readonly revealedPhone = signal<Map<string, string | null>>(new Map());
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollRounds = 0;
  private restoreScroll = 0;

  readonly discoveryLabels = DISCOVERY_LABELS;
  readonly discoveryTones = DISCOVERY_TONES;
  readonly facebookSearchUrl = facebookSearchUrl;

  readonly territory = computed<SearchTerritory | null>(() => this.options()?.territories.find((t) => t.key === this.sel().territory) ?? null);
  readonly chosenCategories = computed<SearchCategory[]>(() => (this.options()?.categories ?? []).filter((c) => this.sel().categories.includes(c.key)));

  /** The Google searches this selection will run — same rules as the server. */
  readonly plannedQueries = computed(() => {
    const s = this.sel();
    const out: string[] = [];
    const add = (q: string) => { if (q && !out.some((o) => o.toLowerCase() === q.toLowerCase())) out.push(q); };
    for (const c of this.options()?.categories ?? []) {
      const subs = c.subcategories.filter((x) => s.subcategories.includes(x.key));
      if (s.categories.includes(c.key)) (subs.length ? subs.map((x) => x.query) : c.queries).forEach(add);
      else subs.forEach((x) => add(x.query));
    }
    s.keywords.split(/[,\n]/).map((k) => k.trim()).filter(Boolean).slice(0, 5).forEach(add);
    return out;
  });
  readonly plannedAreas = computed(() => {
    const s = this.sel();
    if (s.locationType === 'territory') return this.territory()?.areas ?? [];
    return s.location.trim() ? [s.location.trim()] : [];
  });
  readonly plannedCount = computed(() => this.plannedQueries().length * this.plannedAreas().length);
  readonly canSearch = computed(() => this.plannedQueries().length > 0 && this.plannedAreas().length > 0 && !this.loading());

  readonly items = computed(() => this.results()?.items ?? []);
  readonly existingCount = computed(() => this.items().filter((l) => this.isExisting(l)).length);
  readonly visible = computed(() => this.items().filter((l) => (this.showExisting() || !this.isExisting(l)) && (!this.noWebsiteOnly() || !l.website)
    && (!this.hideSeen() || !this.seenBefore(l))));
  readonly seenCount = computed(() => this.items().filter((l) => this.seenBefore(l)).length);
  readonly selectable = computed(() => this.visible().filter((l) => !this.opportunityFor()[l.id]));
  readonly allSelected = computed(() => this.selectable().length > 0 && this.selectable().every((l) => this.selected().has(l.id)));
  readonly selectedCount = computed(() => this.selectable().filter((l) => this.selected().has(l.id)).length);

  readonly mapPoints = computed<MapPoint[]>(() => this.visible()
    .map((lead, i) => ({ lead, n: i + 1 }))
    .filter(({ lead }) => typeof lead.latitude === 'number' && typeof lead.longitude === 'number')
    .map(({ lead, n }) => ({
      id: lead.id, n, name: lead.name, lat: lead.latitude as number, lng: lead.longitude as number,
      tone: this.opportunityFor()[lead.id] ? 'added' : lead.possibleMatch ? 'match' : !lead.website ? 'noweb' : 'default',
    })));

  ngOnInit(): void {
    // Qualifiers work through businesses one at a time in the qualifying session (ADR 0016).
    if (this.org.hasPermission('qualification.work') && !this.org.hasPermission('outreach.send')) {
      this.router.navigate(['/app/qualify'], { replaceUrl: true });
      return;
    }
    this.loadSavedSearches();
    this.leadService.searchOptions().subscribe({
      next: (res) => {
        this.options.set(res.data);
        if (!this.state.snapshot) this.applyStartingSelection(res.data);
      },
      error: () => this.optionsError.set('Couldn’t load the search options. Reload the page to try again.'),
    });
    try {
      const raw = readStorage(LAST_SEARCH_KEY);
      if (raw) this.lastSearch.set({ ...emptySelection(), ...JSON.parse(raw) });
    } catch { /* ignore a corrupt saved search */ }

    const snap = this.state.snapshot;
    if (snap) {
      this.sel.set(snap.selection);
      this.results.set(snap.results);
      this.searched.set(snap.searched);
      this.opportunityFor.set(snap.opportunityFor);
      this.discoveries.set(snap.discoveries);
      this.savedContact.set(snap.savedContact);
      this.needsReview.set(snap.needsReview);
      this.showExisting.set(snap.showExisting);
      this.noWebsiteOnly.set(snap.noWebsiteOnly);
      this.selected.set(new Set(snap.selected));
      this.restoreScroll = snap.scrollTop;
      setTimeout(() => { const el = this.scroller(); if (el) el.scrollTop = this.restoreScroll; }, 0);
      this.pollSaved();
    }
  }

  ngOnDestroy(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.state.snapshot = {
      selection: this.sel(),
      results: this.results(),
      searched: this.searched(),
      opportunityFor: this.opportunityFor(),
      discoveries: Object.fromEntries(Object.entries(this.discoveries()).filter(([, v]) => v !== 'checking')),
      savedContact: this.savedContact(),
      needsReview: this.needsReview(),
      showExisting: this.showExisting(),
      noWebsiteOnly: this.noWebsiteOnly(),
      selected: [...this.selected()],
      scrollTop: this.scroller()?.scrollTop ?? 0,
    };
  }

  private scroller(): HTMLElement | null {
    return document.querySelector('.content') as HTMLElement | null;
  }

  /** Last search if there is one, else the first territory plus personal defaults from Settings. */
  private applyStartingSelection(options: SearchOptions): void {
    const last = this.lastSearch();
    if (last) {
      this.sel.set(last);
      return;
    }
    const start = { ...emptySelection(), territory: options.territories[0]?.key ?? '' };
    this.sel.set(start);
    this.settings.me().subscribe({
      next: (me) => {
        const e = me.effective;
        if (this.searched()) return;
        this.patch({
          keywords: this.sel().keywords || e.searchKeywords || '',
          location: this.sel().location || e.searchLocation || '',
          radius: e.searchRadius || 10,
        });
        if (e.searchKeywords) this.showMoreOptions.set(true);
      },
      error: () => undefined,
    });
  }

  patch(changes: Partial<SearchSelection>): void {
    this.sel.set({ ...this.sel(), ...changes });
  }

  toggleCategory(key: string): void {
    const s = this.sel();
    const on = s.categories.includes(key);
    const category = this.options()?.categories.find((c) => c.key === key);
    this.patch({
      categories: on ? s.categories.filter((k) => k !== key) : [...s.categories, key],
      // Dropping a category drops its subcategories too.
      subcategories: on && category ? s.subcategories.filter((k) => !category.subcategories.some((x) => x.key === k)) : s.subcategories,
    });
  }

  hasSubPicked(c: SearchCategory): boolean {
    return c.subcategories.some((x) => this.sel().subcategories.includes(x.key));
  }

  toggleSub(key: string): void {
    const s = this.sel();
    this.patch({ subcategories: s.subcategories.includes(key) ? s.subcategories.filter((k) => k !== key) : [...s.subcategories, key] });
  }

  presetSummary(p: SearchPreset): string {
    const o = this.options();
    if (!o) return '';
    const subs = o.categories.flatMap((c) => c.subcategories).filter((x) => p.subcategories.includes(x.key)).map((x) => x.label);
    const cats = o.categories.filter((c) => p.categories.includes(c.key) && !c.subcategories.some((x) => p.subcategories.includes(x.key))).map((c) => c.label);
    const territory = o.territories.find((t) => t.key === p.territory);
    return `${[...cats, ...subs].join(', ')} · ${territory ? territory.areas.join(', ') : 'territory not found'}`;
  }

  /** A preset only fills the form — the employee reviews it and presses “Find businesses”. */
  applyPreset(p: SearchPreset): void {
    this.sel.set({
      ...emptySelection(), categories: [...p.categories], subcategories: [...p.subcategories], locationType: 'territory', territory: p.territory, radius: this.sel().radius,
    });
  }

  applyLast(): void {
    const last = this.lastSearch();
    if (last) this.sel.set({ ...last });
  }

  lastSummary(): string {
    const last = this.lastSearch();
    const o = this.options();
    if (!last || !o) return '';
    const labels = [
      ...o.categories.filter((c) => last.categories.includes(c.key)).map((c) => c.label),
      ...o.categories.flatMap((c) => c.subcategories).filter((x) => last.subcategories.includes(x.key)).map((x) => x.label),
      ...last.keywords.split(',').map((k) => k.trim()).filter(Boolean),
    ];
    const where = last.locationType === 'territory' ? (o.territories.find((t) => t.key === last.territory)?.name ?? 'a territory') : `${last.location}${last.wholeArea ? '' : ` (${last.radius} mi)`}`;
    return `${labels.join(', ') || 'No types'} · ${where}`;
  }

  toggleDemo(): void {
    const next = !this.demoMode();
    this.demoMode.set(next);
    writeStorage(DEMO_STORAGE_KEY, String(next));
  }

  /** Runs the search again for the next page of Google results. */
  findMore(): void {
    this.find(Math.min(this.depth() + 1, 3), true);
  }

  find(depth = 1, keepSelection = false): void {
    if (!this.canSearch()) return;
    this.depth.set(depth);
    if (!keepSelection) this.activeSavedSearch.set(null);
    const s = this.sel();
    writeStorage(LAST_SEARCH_KEY, JSON.stringify(s));
    this.lastSearch.set({ ...s });
    this.loading.set(true);
    this.searched.set(true);
    this.searchError.set('');
    this.expandedId.set(null);
    this.selected.set(new Set());
    this.bulkNotice.set('');
    const area = s.locationType === 'territory' || s.wholeArea;
    this.leadService.guidedSearch({
      categories: s.categories,
      subcategories: s.subcategories,
      keywords: s.keywords,
      mode: area ? 'area' : 'radius',
      location: s.location.trim(),
      areas: s.locationType === 'territory' ? (this.territory()?.areas ?? []) : [],
      radius: Number(s.radius) || 10,
      minRating: s.minRating ? Number(s.minRating) : null,
      minReviews: s.minReviews ? Number(s.minReviews) : null,
      demo: this.demoMode(),
      depth,
      savedSearchId: this.activeSavedSearch(),
    }).subscribe({
      next: (res) => {
        this.results.set(res.data);
        const opportunities: Record<string, string> = {};
        const discoveries: Record<string, RowDiscovery> = {};
        for (const item of res.data.items) {
          if (item.pipeline && !item.pipeline.archived) opportunities[item.id] = item.pipeline.opportunityId;
          if (item.discovery) discoveries[item.id] = item.discovery;
        }
        this.opportunityFor.set(opportunities);
        this.discoveries.set(discoveries);
        this.savedContact.set({});
        this.needsReview.set({});
        this.loading.set(false);
      },
      error: (err) => {
        this.loading.set(false);
        this.results.set(null);
        this.searchError.set(err.error?.message || 'The search didn’t work. Try again in a moment.');
      },
    });
  }

  /** Seen in an earlier search (not this sitting) or set aside as not a fit, and not already a lead. */
  seenBefore(lead: Lead): boolean {
    return Boolean(lead.seen && lead.seen.status !== 'saved' && !lead.pipeline);
  }

  seenLabel(lead: Lead): string {
    if (lead.seen?.status === 'dismissed') return 'Not a fit';
    return lead.seen ? 'Seen ' + new Date(lead.seen.firstSeenAt).toLocaleDateString() : '';
  }

  /** "Not a fit": set aside so later searches can hide it. */
  dismiss(lead: Lead): void {
    const id = lead.googlePlaceId || lead.id;
    const undo = lead.seen?.status === 'dismissed';
    this.sales.dismissResult(id, undo).subscribe({
      next: () => this.patchItem(lead.id, { seen: undo ? null : { status: 'dismissed', firstSeenAt: lead.seen?.firstSeenAt ?? new Date().toISOString() } }),
    });
  }

  private patchItem(id: string, changes: Partial<Lead>): void {
    const r = this.results();
    if (!r) return;
    this.results.set({ ...r, items: r.items.map((l) => (l.id === id ? { ...l, ...changes } : l)) });
  }

  loadSavedSearches(): void {
    this.sales.savedSearches().subscribe({ next: (res) => this.savedSearches.set(res.searches), error: () => undefined });
  }

  /** Saves the current choices under a name, to run again later and continue where it left off. */
  saveCurrentSearch(): void {
    const name = globalThis.prompt('Name this search (e.g. “Rockland salons, no website”)', this.searchQueryLabel().slice(0, 80));
    if (!name?.trim()) return;
    this.sales.saveSearch(name.trim(), { selection: this.sel(), hideSeen: this.hideSeen() }).subscribe({
      next: (res) => { this.savedSearches.set(res.searches); this.activeSavedSearch.set(res.id); },
    });
  }

  /** Runs a saved search, hiding what the team has already seen ("continue"). */
  runSavedSearch(id: string): void {
    const saved = this.savedSearches().find((s) => s.id === id);
    if (!saved) return;
    const selection = (saved.params as { selection?: SearchSelection }).selection;
    if (selection) this.sel.set({ ...emptySelection(), ...selection });
    this.hideSeen.set(true);
    this.activeSavedSearch.set(id);
    this.find(1, true);
  }

  removeSavedSearch(id: string): void {
    this.sales.deleteSearch(id).subscribe({
      next: (res) => {
        this.savedSearches.set(res.searches);
        if (this.activeSavedSearch() === id) this.activeSavedSearch.set(null);
      },
    });
  }

  isExisting(lead: Lead): boolean {
    return Boolean(lead.pipeline && (!lead.pipeline.archived || lead.pipeline.isClient));
  }

  // ---------------------------------------------------------------- selection

  toggleSelect(lead: Lead): void {
    const next = new Set(this.selected());
    if (next.has(lead.id)) next.delete(lead.id); else next.add(lead.id);
    this.selected.set(next);
  }

  toggleAll(): void {
    this.selected.set(this.allSelected() ? new Set() : new Set(this.selectable().map((l) => l.id)));
  }

  // ---------------------------------------------------------------- saving

  /** Adds a result to Leads (ADR 0011). Possible duplicates are reviewed, never merged silently. */
  saveLead(lead: Lead, options: { confirmNew?: boolean; existingOrganizationId?: string } = {}, fromBulk = false): Promise<'saved' | 'review' | 'failed'> {
    return new Promise((resolve) => {
      if (this.saving().has(lead.id) || this.opportunityFor()[lead.id]) { resolve('saved'); return; }
      this.setSaving(lead.id, true);
      const id = lead.googlePlaceId || lead.id;
      const leadToSave: Lead = this.revealedPhone().has(id) ? { ...lead, phone: this.revealedPhone().get(id) ?? undefined } : lead;
      const { isSaved, pipeline, possibleMatch, matchedQueries, searchArea, discovery, ...leadData } = leadToSave;
      this.sales.createLead({ leadData: { ...leadData, source: lead.source === 'demo' ? 'demo' : 'google' }, ...options }).subscribe({
        next: (res) => {
          if (res.qualificationStatus === 'draft') this.drafts.set(new Set([...this.drafts(), res.opportunityId]));
          this.markSaved(lead, res.opportunityId);
          this.savedContact.set({ ...this.savedContact(), [lead.id]: res.discovery ?? null });
          this.review.set(null);
          this.setSaving(lead.id, false);
          this.pollSaved();
          resolve('saved');
        },
        error: (err) => {
          this.setSaving(lead.id, false);
          if (err.status === 409 && err.error?.existingOpportunityId) {
            this.markSaved(lead, err.error.existingOpportunityId);
            resolve('saved');
          } else if (err.status === 409 && err.error?.possibleDuplicates) {
            this.needsReview.set({ ...this.needsReview(), [lead.id]: err.error.possibleDuplicates });
            if (!fromBulk) this.review.set({ lead, duplicates: err.error.possibleDuplicates });
            resolve('review');
          } else {
            this.saveErrors.set({ ...this.saveErrors(), [lead.id]: err.error?.message || 'Couldn’t save — try again' });
            resolve('failed');
          }
        },
      });
    });
  }

  private setSaving(id: string, on: boolean): void {
    const next = new Set(this.saving());
    if (on) next.add(id); else next.delete(id);
    this.saving.set(next);
  }

  private markSaved(lead: Lead, opportunityId: string): void {
    this.opportunityFor.set({ ...this.opportunityFor(), [lead.id]: opportunityId });
    const next = new Set(this.selected());
    next.delete(lead.id);
    this.selected.set(next);
    const reviews = { ...this.needsReview() };
    delete reviews[lead.id];
    this.needsReview.set(reviews);
  }

  /** Saves the selected results one at a time; possible duplicates wait for review. */
  async saveSelected(): Promise<void> {
    const leads = this.selectable().filter((l) => this.selected().has(l.id));
    if (!leads.length || this.bulkBusy()) return;
    this.bulkBusy.set('save');
    this.bulkNotice.set('');
    const counts = { saved: 0, review: 0, failed: 0 };
    for (const lead of leads) counts[await this.saveLead(lead, {}, true)] += 1;
    this.bulkBusy.set(null);
    const parts = [`Added ${counts.saved} to outreach`];
    if (counts.review) parts.push(`${counts.review} may already be in Leadzaro — review them in the list`);
    if (counts.failed) parts.push(`${counts.failed} couldn’t be saved`);
    this.bulkNotice.set(`${parts.join(' · ')}.`);
  }

  openReview(lead: Lead): void {
    const duplicates = this.needsReview()[lead.id];
    if (duplicates) this.review.set({ lead, duplicates });
  }

  openLead(lead: Lead): void {
    const id = this.opportunityFor()[lead.id];
    if (!id) return;
    this.router.navigate([this.inQualification(lead) ? '/app/qualify' : '/app/leads', id]);
  }

  // ---------------------------------------------------------------- the one path to Reach out (ADR 0021)

  /** Where an added business stands: researching → ready, or needs a contact. Null for rows not added here. */
  outreachOf(lead: Lead): OutreachState | null {
    if (!this.opportunityFor()[lead.id] || !(lead.id in this.savedContact())) return null;
    const c = this.savedContact()[lead.id];
    if (c?.outreach) return c.outreach;
    return { state: 'researching', label: 'Researching…', ways: [] };
  }

  waysLabel(ways: string[]): string {
    return ways.map((w) => WAY_LABELS[w] ?? w).join(' · ');
  }

  openFix(lead: Lead): void {
    this.fixOpen.set(this.fixOpen() === lead.id ? null : lead.id);
    this.fixText.set('');
    this.fixMsg.set('');
  }

  /** Saves whatever ways to reach them the pasted text contains, then shows where the business stands. */
  saveFix(lead: Lead): void {
    const id = this.opportunityFor()[lead.id];
    if (!id || this.fixBusy() || !this.fixText().trim()) return;
    this.fixBusy.set(true);
    this.fixMsg.set('');
    this.sales.pasteContactPoints(id, { text: this.fixText(), save: true }).subscribe({
      next: () => this.refreshRow(lead, id),
      error: (e) => { this.fixBusy.set(false); this.fixMsg.set(e.error?.message === 'Nothing to save.' ? 'Nothing in that looks like an email, a page address or a phone number.' : e.error?.message || 'Couldn’t save that. Try again.'); },
    });
  }

  private refreshRow(lead: Lead, id: string, retried = false): void {
    this.sales.contactStatus([id]).subscribe({
      next: (status) => {
        const c = status[id];
        if (c) this.savedContact.set({ ...this.savedContact(), [lead.id]: c });
        const st = c?.outreach;
        if (st?.state === 'sent_back' && st.ways.length && !retried) {
          this.sales.backToOutreach(id).subscribe({ next: () => this.refreshRow(lead, id, true), error: () => this.fixBusy.set(false) });
          return;
        }
        this.fixBusy.set(false);
        if (st?.state === 'ready') { this.fixOpen.set(null); this.fixText.set(''); }
        else this.fixMsg.set('Saved. Reach out still needs an email, a Facebook or Instagram page, or a contact form.');
      },
      error: () => { this.fixBusy.set(false); this.fixMsg.set('Saved, but couldn’t refresh. Reload to see it.'); },
    });
  }

  /** Not worth contacting after all: it leaves the queue (the same as "Not a fit" in Reach out). */
  notFitAdded(lead: Lead): void {
    const id = this.opportunityFor()[lead.id];
    if (!id || this.fixBusy()) return;
    this.fixBusy.set(true);
    this.sales.logOutcome(id, { channel: 'other', outcome: 'not_a_fit', idempotencyKey: actionKey() }).subscribe({
      next: () => {
        const c = this.savedContact()[lead.id];
        if (c) this.savedContact.set({ ...this.savedContact(), [lead.id]: { ...c, outreach: { state: 'closed', label: 'Not a fit', ways: [] } } });
        this.fixBusy.set(false);
        this.fixOpen.set(null);
      },
      error: (e) => { this.fixBusy.set(false); this.fixMsg.set(e.error?.message || 'Couldn’t update it. Try again.'); },
    });
  }

  /** Still being researched (or the person can only qualify): open the qualification workspace. */
  inQualification(lead: Lead): boolean {
    const id = this.opportunityFor()[lead.id];
    const status = lead.pipeline?.qualificationStatus;
    return !this.canOpenLeads() || this.drafts().has(id) || ['draft', 'needs_research', 'needs_correction', 'needs_review', 'ready'].includes(status ?? '');
  }

  // ---------------------------------------------------------------- email discovery

  /** The email state for a row: the saved lead's record, else a check run from this screen. */
  contactFor(lead: Lead): { status: DiscoveryStatus; email: string | null; sourceUrl: string | null; summary: string | null; facebookUrl: string | null } | null {
    const saved = this.savedContact()[lead.id] ?? lead.pipeline?.contact ?? null;
    if (saved && (this.opportunityFor()[lead.id] || lead.pipeline)) {
      return { status: saved.status, email: saved.email, sourceUrl: saved.emailSourceUrl, summary: saved.summary, facebookUrl: saved.facebookUrl || saved.facebookSuggestion?.url || null };
    }
    const d = this.discoveries()[lead.id];
    if (d === 'checking') return { status: 'checking', email: null, sourceUrl: null, summary: null, facebookUrl: null };
    if (d && d !== 'error') return { status: d.status, email: d.email, sourceUrl: d.emailSourceUrl, summary: d.summary, facebookUrl: d.facebook?.url ?? null };
    return null;
  }

  isSocial(lead: Lead): boolean {
    return /facebook\.com|instagram\.com/i.test(lead.website || '');
  }

  /** Follows research on just-added businesses until each is ready or needs a contact (bounded). */
  private pollSaved(): void {
    if (this.pollTimer) return;
    this.pollRounds = 0;
    const tick = () => {
      this.pollTimer = null;
      const waiting = Object.entries(this.savedContact())
        .filter(([, c]) => !c || c.status === 'checking' || !c.outreach || c.outreach.state === 'researching')
        .map(([rowId]) => rowId);
      if (!waiting.length || this.pollRounds > 60) return;
      this.pollRounds += 1;
      const ids = waiting.map((rowId) => this.opportunityFor()[rowId]).filter(Boolean);
      this.sales.contactStatus(ids).subscribe({
        next: (status) => {
          const next = { ...this.savedContact() };
          for (const rowId of waiting) {
            const oppId = this.opportunityFor()[rowId];
            if (status[oppId]) next[rowId] = status[oppId];
          }
          this.savedContact.set(next);
          this.pollTimer = setTimeout(tick, 4000);
        },
        error: () => { this.pollTimer = setTimeout(tick, 8000); },
      });
    };
    this.pollTimer = setTimeout(tick, 1500);
  }

  /** One factual observation for the row — never a judgement about their website's quality. */
  observation(lead: Lead): string | null {
    const c = this.contactFor(lead);
    const d = this.discoveries()[lead.id];
    const site = d && d !== 'checking' && d !== 'error' ? d.website : null;
    if (!lead.website) return 'No website listed on their Google profile';
    if (/facebook\.com|instagram\.com/i.test(lead.website)) return 'Google listing links to a social profile, not a website';
    if (site?.standalone && site.reachable === false) return `Website didn’t load when checked (${site.error})`;
    if (site?.standalone && site.reachable && site.secure === false) return 'Website loaded without https when checked';
    if (c?.status === 'none_found') return 'No public email on their website';
    return null;
  }

  // ---------------------------------------------------------------- phone & details (secondary)

  revealPhone(lead: Lead): void {
    const id = lead.googlePlaceId || lead.id;
    if (this.revealingPhone().has(id) || this.revealedPhone().has(id)) return;
    this.revealingPhone.update((s) => new Set([...s, id]));
    this.leadService.getContactDetails(id).subscribe({
      next: (res) => {
        this.revealedPhone.update((m) => new Map([...m, [id, res.data.details.phone]]));
        this.revealingPhone.update((s) => { const n = new Set(s); n.delete(id); return n; });
      },
      error: () => {
        this.revealedPhone.update((m) => new Map([...m, [id, null]]));
        this.revealingPhone.update((s) => { const n = new Set(s); n.delete(id); return n; });
      },
    });
  }

  resolvedPhone(lead: Lead): string | null {
    if (lead.phone || lead.source !== 'google') return lead.phone ?? null;
    return this.revealedPhone().get(lead.googlePlaceId || lead.id) ?? null;
  }

  toggleDetails(lead: Lead): void {
    if (this.expandedId() === lead.id) { this.expandedId.set(null); return; }
    this.expandedId.set(lead.id);
    const id = lead.googlePlaceId || lead.id;
    if (lead.source !== 'google' || this.details()[id]) return;
    this.details.set({ ...this.details(), [id]: 'loading' });
    this.leadService.getFullDetails(id).subscribe({
      next: (res) => {
        this.details.set({ ...this.details(), [id]: res.data.details });
        if (!this.revealedPhone().has(id)) this.revealedPhone.update((m) => new Map([...m, [id, res.data.details.phone]]));
      },
      error: () => this.details.set({ ...this.details(), [id]: 'error' }),
    });
  }

  detailsFor(lead: Lead): PlaceDetails | 'loading' | 'error' | null {
    return this.details()[lead.googlePlaceId || lead.id] ?? null;
  }

  loadedDetails(lead: Lead): PlaceDetails | null {
    const d = this.detailsFor(lead);
    return d && d !== 'loading' && d !== 'error' ? d : null;
  }

  pickFromMap(id: string): void {
    const lead = this.items().find((l) => l.id === id);
    if (!lead) return;
    if (this.expandedId() !== id) this.toggleDetails(lead);
    setTimeout(() => document.getElementById(`row-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
  }

  addressLine(lead: Lead): string {
    return [lead.address, lead.city, lead.state, lead.zip].filter((part) => !!part).join(', ') || 'No address listed';
  }

  place(lead: Lead): string {
    return [lead.city, lead.state].filter(Boolean).join(', ');
  }

  host(url: string): string {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
  }

  formatRating(rating: number | null | undefined): string {
    return rating ? rating.toFixed(1) : '—';
  }

  searchQueryLabel(): string {
    return this.plannedQueries().join(' · ');
  }
}
