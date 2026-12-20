import { Component, OnChanges, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { SalesService } from '../../../core/services/sales.service';
import { Brand, Finding, FindingsResponse, OutreachPriority } from '../../../core/models/sales.model';

const CONFIDENCE: Record<string, { label: string; tone: string }> = {
  confirmed: { label: 'Confirmed', tone: 'tag-success' }, likely: { label: 'Likely', tone: 'tag-info' }, possible: { label: 'Possible — check', tone: 'tag-warning' },
};
const SOURCES: Record<string, string> = { check: 'Automatic check', ai: 'AI read their homepage', employee: 'Added by a teammate' };
const CATEGORIES: { key: string; label: string }[] = [
  { key: 'other', label: 'Something else' }, { key: 'no_website', label: 'No website' }, { key: 'social_only', label: 'Only a social page' },
  { key: 'not_mobile_friendly', label: 'Not mobile-friendly' }, { key: 'slow_mobile', label: 'Slow on phones' }, { key: 'outdated_site', label: 'Looks out of date' },
  { key: 'no_online_booking', label: 'No online booking' }, { key: 'no_online_ordering', label: 'No online ordering' }, { key: 'no_contact_form', label: 'No contact form' },
  { key: 'no_app', label: 'No app' },
];

/**
 * Why this business might want our help (Leadzaro V2, ADR 0019): what the
 * automatic checks saw, the AI's wording of it, and what teammates noticed —
 * each with its evidence. Plus the outreach priority with its reasons, and
 * which brand the outreach comes from.
 */
@Component({
  selector: 'app-opportunities',
  standalone: true,
  imports: [FormsModule],
  template: `
    <section class="card side-card" aria-label="Opportunities">
      <header class="side-head">
        <h3>Opportunities</h3>
        @if (priority(); as p) { <span class="score" [title]="p.reasons.join(' · ')">Priority {{ p.score }}</span> }
      </header>
      @if (priority(); as p) { <p class="reasons">{{ p.reasons.join(' · ') }}</p> }

      @if (brands().length > 1) {
        <label class="brand">Outreach as
          <select class="form-control" [ngModel]="brandId()" (ngModelChange)="setBrand($event)" [disabled]="!canEdit() || busy()" aria-label="Brand for this lead">
            @for (b of activeBrands(); track b.id) { <option [value]="b.id">{{ b.name }}</option> }
          </select>
        </label>
      }

      @if (loading()) {
        <p class="note">Loading…</p>
      } @else if (!open().length) {
        <p class="note">Nothing recorded yet. Research adds what it can check; add what you notice yourself.</p>
      } @else {
        <ul class="items">
          @for (f of open(); track f.id) {
            <li>
              <div class="line"><strong>{{ f.label }}</strong>
                <span [class]="'tag ' + tone(f)">{{ f.status === 'confirmed' ? 'Confirmed' : confidence(f) }}</span></div>
              <p class="obs">{{ f.observation }}</p>
              @if (f.background) { <p class="note">Not used in messages: speed is different on every phone. Press “Looks right” to use it.</p> }
              @if (f.evidence.quote) { <p class="evidence">“{{ f.evidence.quote }}”</p> }
              @if (f.benefit || f.angle || f.suggestedService) {
                <p class="ai">@if (f.suggestedService) { <span class="fit">Fits {{ f.suggestedService }}</span> }
                  @if (f.benefit) { {{ f.benefit }} } @if (f.angle) { <em>Try: {{ f.angle }}</em> }</p>
              }
              <p class="note">{{ source(f) }}@if (f.evidence.pages?.length) { · {{ f.evidence.pages!.length }} page{{ f.evidence.pages!.length === 1 ? '' : 's' }} checked }@if (f.evidence.checkedOn) { · {{ f.evidence.checkedOn }} }</p>
              @if (canEdit()) {
                <div class="actions">
                  @if (f.status !== 'confirmed') { <button class="btn btn-outline btn-xs" (click)="review(f, 'confirm')" [disabled]="busy()">Looks right</button> }
                  <button class="link-btn danger" (click)="review(f, 'dismiss')" [disabled]="busy()">not right</button>
                </div>
              }
            </li>
          }
        </ul>
      }

      @if (dismissed().length) {
        <details class="set-aside"><summary>{{ dismissed().length }} set aside</summary>
          @for (f of dismissed(); track f.id) {
            <p class="note">{{ f.label }}: {{ f.observation }}@if (canEdit()) { · <button class="link-btn" (click)="review(f, 'restore')" [disabled]="busy()">restore</button> }</p>
          }
        </details>
      }

      @if (canEdit()) {
        @if (adding()) {
          <div class="add">
            <select class="form-control" [(ngModel)]="newCategory" aria-label="Kind of opportunity">
              @for (c of categories; track c.key) { <option [value]="c.key">{{ c.label }}</option> }
            </select>
            <textarea class="form-control" rows="2" [(ngModel)]="newObservation" maxlength="1000" placeholder="What you noticed, e.g. “Their menu is a blurry photo on Facebook”" aria-label="What you noticed"></textarea>
            <div class="actions">
              <button class="btn btn-ghost btn-sm" (click)="adding.set(false)">Cancel</button>
              <button class="btn btn-primary btn-sm" (click)="add()" [disabled]="busy() || !newObservation.trim()">Add</button>
            </div>
          </div>
        } @else {
          <div class="foot">
            <button class="link-btn" (click)="adding.set(true)">+ Add what you noticed</button>
            @if (aiEnabled() && open().length) { <button class="link-btn" (click)="analyze()" [disabled]="busy()" title="Has the AI suggest a matching service and a way to bring each one up">{{ busy() ? 'Working…' : 'Explain with AI' }}</button> }
          </div>
        }
      }
      @if (info()) { <p class="note">{{ info() }}</p> }
      @if (error()) { <div class="alert alert-error">{{ error() }}</div> }
    </section>
  `,
  styles: [`
    .side-card { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
    .side-head { display: flex; justify-content: space-between; align-items: center; h3 { margin: 0; font-size: .95rem; } }
    .score { font-size: .72rem; font-weight: 600; color: var(--primary-dark); border: 1px solid currentColor; border-radius: 999px; padding: 1px 8px; }
    .reasons { margin: -4px 0 0; font-size: .75rem; color: var(--text-secondary); }
    .brand { display: flex; flex-direction: column; gap: 3px; font-size: .72rem; color: var(--text-muted); }
    .items { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
    .items li { display: flex; flex-direction: column; gap: 3px; padding-bottom: 10px; border-bottom: 1px solid var(--border); &:last-child { border-bottom: none; padding-bottom: 0; } }
    .line { display: flex; gap: 8px; align-items: center; font-size: .8125rem; }
    .obs { margin: 0; font-size: .8rem; }
    .evidence { margin: 0; font-size: .72rem; color: var(--text-secondary); font-style: italic; overflow-wrap: anywhere; }
    .ai { margin: 0; font-size: .75rem; color: var(--text-secondary); em { display: block; margin-top: 2px; } }
    .fit { font-weight: 600; color: var(--primary-dark); margin-right: 4px; }
    .note { font-size: .72rem; color: var(--text-muted); margin: 0; }
    .actions, .foot { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    .foot { justify-content: space-between; }
    .add { display: flex; flex-direction: column; gap: 6px; .actions { justify-content: flex-end; } }
    .set-aside summary { cursor: pointer; font-size: .75rem; color: var(--text-secondary); }
    .btn-xs { padding: 2px 8px; font-size: .72rem; }
    .link-btn { border: none; background: none; padding: 0; cursor: pointer; font: inherit; font-size: .72rem; color: var(--primary-dark); &:hover { text-decoration: underline; } &.danger { color: var(--text-muted); } }
  `],
})
export class OpportunitiesComponent implements OnChanges {
  private readonly sales = inject(SalesService);

  readonly opportunityId = input.required<string>();
  readonly canEdit = input(false);
  /** Bumped by the parent when research finishes, to reload. */
  readonly refresh = input(0);
  readonly changed = output<void>();

  readonly findings = signal<Finding[]>([]);
  readonly priority = signal<OutreachPriority | null>(null);
  readonly brands = signal<Brand[]>([]);
  readonly brandId = signal<string | null>(null);
  readonly aiEnabled = signal(false);
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly adding = signal(false);
  readonly error = signal('');
  readonly info = signal('');
  readonly open = computed(() => this.findings().filter((f) => f.status !== 'dismissed'));
  readonly dismissed = computed(() => this.findings().filter((f) => f.status === 'dismissed'));
  readonly activeBrands = computed(() => this.brands().filter((b) => b.status === 'active' || b.id === this.brandId()));
  readonly categories = CATEGORIES;
  newCategory = 'other';
  newObservation = '';
  private brandsLoaded = false;

  ngOnChanges(): void {
    this.load();
    if (!this.brandsLoaded) {
      this.brandsLoaded = true;
      this.sales.brands().subscribe({ next: (res) => this.brands.set(res.brands), error: () => undefined });
    }
  }

  private apply(res: FindingsResponse): void {
    this.findings.set(res.findings);
    this.priority.set(res.priority);
    if (res.brandId !== undefined) this.brandId.set(res.brandId ?? this.brands().find((b) => b.isDefault)?.id ?? null);
    if (res.aiEnabled !== undefined) this.aiEnabled.set(res.aiEnabled);
  }

  private load(): void {
    this.sales.findings(this.opportunityId()).subscribe({
      next: (res) => { this.apply(res); this.loading.set(false); },
      error: () => this.loading.set(false),
    });
  }

  confidence(f: Finding): string { return CONFIDENCE[f.confidence]?.label ?? f.confidence; }
  tone(f: Finding): string { return f.status === 'confirmed' ? 'tag-success' : (CONFIDENCE[f.confidence]?.tone ?? ''); }
  source(f: Finding): string { return SOURCES[f.source] ?? f.source; }

  private done(res: FindingsResponse): void {
    this.busy.set(false);
    this.apply(res);
    this.changed.emit();
  }

  private failed(err: { error?: { message?: string } }): void {
    this.busy.set(false);
    this.error.set(err.error?.message || 'Not saved — try again.');
  }

  review(f: Finding, action: 'confirm' | 'dismiss' | 'restore'): void {
    this.busy.set(true);
    this.error.set('');
    this.sales.reviewFinding(this.opportunityId(), f.id, action).subscribe({ next: (res) => this.done(res), error: (err) => this.failed(err) });
  }

  add(): void {
    this.busy.set(true);
    this.error.set('');
    this.sales.addFinding(this.opportunityId(), { observation: this.newObservation.trim(), category: this.newCategory }).subscribe({
      next: (res) => { this.adding.set(false); this.newObservation = ''; this.newCategory = 'other'; this.done(res); },
      error: (err) => this.failed(err),
    });
  }

  analyze(): void {
    this.busy.set(true);
    this.error.set('');
    this.info.set('');
    this.sales.analyzeFindings(this.opportunityId()).subscribe({
      next: (res) => {
        this.done(res);
        if (res.analysis && !res.analysis.ok) this.info.set(res.analysis.reason === 'budget' ? 'The AI budget is used up for now.' : 'The AI couldn’t explain these right now.');
      },
      error: (err) => this.failed(err),
    });
  }

  setBrand(brandId: string): void {
    if (!brandId || brandId === this.brandId()) return;
    this.busy.set(true);
    this.error.set('');
    this.sales.setLeadBrand(this.opportunityId(), brandId).subscribe({
      next: (res) => { this.busy.set(false); this.brandId.set(res.brandId); this.info.set(`Outreach for this lead now comes from ${res.brandName}.`); this.changed.emit(); },
      error: (err) => this.failed(err),
    });
  }
}
