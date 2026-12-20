import { Component, OnChanges, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { SalesService } from '../../../core/services/sales.service';
import { ContactPoint, PastedItem, ResearchRunSummary } from '../../../core/models/sales.model';

const KIND_LABELS: Record<string, string> = {
  email: 'Email', phone: 'Phone', facebook: 'Facebook', instagram: 'Instagram', contact_form: 'Contact form', tiktok: 'TikTok',
  youtube: 'YouTube', linkedin: 'LinkedIn', x: 'X', yelp: 'Yelp', linktree: 'Linktree', website: 'Website', other: 'Other',
};
const CONFIDENCE_LABELS: Record<string, string> = { confirmed: 'Confirmed', likely: 'Likely theirs', possible: 'Possible — check' };
const CONFIDENCE_TONES: Record<string, string> = { confirmed: 'tag-success', likely: 'tag-info', possible: 'tag-warning' };
const PASTE_SOURCES: { key: string; label: string }[] = [
  { key: 'facebook', label: 'Facebook page' }, { key: 'social', label: 'Instagram / other profile' }, { key: 'google_business', label: 'Google listing' },
  { key: 'directory', label: 'Directory (Yelp, BBB…)' }, { key: 'website', label: 'Their website' }, { key: 'other', label: 'Other' },
];

/**
 * Every way to reach the business that research found or a person added
 * (Leadzaro V2, ADR 0019), with how sure we are and where it came from.
 * Likely and possible finds wait for one click: "Theirs" or "Not theirs".
 * "Paste text" reads emails, phones and profile links out of anything copied
 * from their Facebook About section, a directory or a signature.
 */
@Component({
  selector: 'app-contact-methods',
  standalone: true,
  imports: [FormsModule],
  template: `
    <section class="card side-card" aria-label="Contact methods">
      <header class="side-head">
        <h3>Ways to reach them</h3>
        @if (canEdit()) { <button class="link-btn" (click)="togglePaste()">{{ pasting() ? 'Close' : 'Paste text' }}</button> }
      </header>

      @if (pasting()) {
        <div class="paste">
          <textarea class="form-control" rows="4" [(ngModel)]="pasteText" placeholder="Paste a page link, their Facebook About section, an email signature…" aria-label="Text to read"></textarea>
          @if (!found()) {
            <div class="actions"><button class="btn btn-primary btn-sm" (click)="readPaste()" [disabled]="busy() || !pasteText.trim()">Read it</button></div>
          } @else if (!found()!.length) {
            <p class="note">Nothing recognisable — no email, phone or profile link in that text.</p>
            <div class="actions"><button class="btn btn-ghost btn-sm" (click)="found.set(null)">Try again</button></div>
          } @else {
            @for (i of found()!; track i.kind + i.value) {
              <label class="pick"><input type="checkbox" [checked]="picked().has(i.kind + ':' + i.value)" (change)="togglePick(i)" />
                <span class="kind">{{ kindLabel(i.kind) }}</span> <span class="v">{{ i.label }}</span></label>
            }
            <label class="src">Copied from
              <select class="form-control" [(ngModel)]="pasteSource" aria-label="Where the text came from">
                @for (s of pasteSources; track s.key) { <option [value]="s.key">{{ s.label }}</option> }
              </select>
            </label>
            <div class="actions">
              <button class="btn btn-ghost btn-sm" (click)="found.set(null)">Back</button>
              <button class="btn btn-primary btn-sm" (click)="savePaste()" [disabled]="busy() || !picked().size">Save {{ picked().size }}</button>
            </div>
          }
        </div>
      }

      @if (loading()) {
        <p class="note">Loading…</p>
      } @else if (!active().length) {
        <p class="note">Nothing found yet.@if (run()?.status === 'queued' || run()?.status === 'running') { Research is running… }</p>
      } @else {
        <ul class="points">
          @for (p of active(); track p.id) {
            <li [class.primary]="p.isPrimary">
              <div class="line">
                <span class="kind">{{ kindLabel(p.kind) }}</span>
                @if (href(p); as link) { <a [href]="link" target="_blank" rel="noopener" class="v">{{ display(p) }}</a> } @else { <span class="v">{{ display(p) }}</span> }
                @if (p.isPrimary) { <span class="main" title="Used for outreach">main</span> }
              </div>
              <div class="meta">
                <span [class]="'tag ' + tone(p.confidence)">{{ confidenceLabel(p) }}</span>
                <span class="note">{{ p.sourceLabel }}@if (p.sourceUrl && safe(p.sourceUrl)) { · <a [href]="p.sourceUrl" target="_blank" rel="noopener">{{ host(p.sourceUrl) }} ↗</a> }@if (p.verification === 'no_mx') { · domain takes no email } @if (p.hasCaptcha) { · has a CAPTCHA }</span>
              </div>
              @if (p.evidence && p.confidence !== 'confirmed') { <p class="evidence">{{ p.source === 'open_data' ? p.evidence : '“' + p.evidence + '”' }}</p> }
              @if (canEdit()) {
                <div class="actions">
                  @if (!p.confirmed && p.confidence !== 'confirmed') { <button class="btn btn-outline btn-xs" (click)="review(p, 'confirm')" [disabled]="busy()">Theirs</button> }
                  @if (!p.isPrimary && ['email', 'facebook', 'instagram', 'phone'].includes(p.kind)) { <button class="link-btn" (click)="review(p, 'primary')" [disabled]="busy()">make main</button> }
                  <button class="link-btn danger" (click)="review(p, 'reject')" [disabled]="busy()">not theirs</button>
                </div>
              }
            </li>
          }
        </ul>
      }

      @if (rejected().length) {
        <details class="set-aside"><summary>{{ rejected().length }} set aside as not theirs</summary>
          @for (p of rejected(); track p.id) {
            <p class="note">{{ kindLabel(p.kind) }}: {{ display(p) }}@if (canEdit()) { · <button class="link-btn" (click)="review(p, 'restore')" [disabled]="busy()">restore</button> }</p>
          }
        </details>
      }

      @if (run(); as r) {
        <details class="checked"><summary>What was checked @if (r.finishedAt) { · {{ when(r.finishedAt) }} }</summary>
          @for (s of r.steps; track $index) { <p class="note">{{ s.summary }}</p> }
          @if (r.cost > 0) { <p class="note">AI cost: \${{ r.cost.toFixed(3) }}</p> }
        </details>
      }
      @if (error()) { <div class="alert alert-error">{{ error() }}</div> }
    </section>
  `,
  styles: [`
    .side-card { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
    .side-head { display: flex; justify-content: space-between; align-items: center; h3 { margin: 0; font-size: .95rem; } }
    .points { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
    .points li { display: flex; flex-direction: column; gap: 3px; padding-bottom: 8px; border-bottom: 1px solid var(--border); &:last-child { border-bottom: none; padding-bottom: 0; } }
    .line { display: flex; gap: 6px; align-items: baseline; min-width: 0; font-size: .8125rem; }
    .kind { color: var(--text-muted); font-size: .68rem; text-transform: uppercase; letter-spacing: .04em; font-weight: 600; flex: none; min-width: 62px; }
    .v { overflow-wrap: anywhere; min-width: 0; }
    .main { font-size: .65rem; font-weight: 600; color: var(--primary-dark); border: 1px solid currentColor; border-radius: 999px; padding: 0 6px; flex: none; }
    .meta { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; padding-left: 68px; }
    .evidence { margin: 0 0 0 68px; font-size: .72rem; color: var(--text-secondary); font-style: italic; overflow-wrap: anywhere; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding-left: 68px; }
    .paste .actions, .paste .src { padding-left: 0; }
    .note { font-size: .72rem; color: var(--text-muted); margin: 0; }
    .paste { display: flex; flex-direction: column; gap: 6px; }
    .pick { display: flex; gap: 6px; align-items: baseline; font-size: .8125rem; }
    .src { display: flex; flex-direction: column; gap: 3px; font-size: .72rem; color: var(--text-muted); }
    .set-aside summary, .checked summary { cursor: pointer; font-size: .75rem; color: var(--text-secondary); }
    .btn-xs { padding: 2px 8px; font-size: .72rem; }
    .link-btn { border: none; background: none; padding: 0; cursor: pointer; font: inherit; font-size: .72rem; color: var(--primary-dark); &:hover { text-decoration: underline; } &.danger { color: var(--text-muted); } }
  `],
})
export class ContactMethodsComponent implements OnChanges {
  private readonly sales = inject(SalesService);

  readonly opportunityId = input.required<string>();
  readonly canEdit = input(false);
  /** Bumped by the parent when research finishes, to reload. */
  readonly refresh = input(0);
  readonly changed = output<void>();

  readonly points = signal<ContactPoint[]>([]);
  readonly run = signal<ResearchRunSummary | null>(null);
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly pasting = signal(false);
  readonly found = signal<PastedItem[] | null>(null);
  readonly picked = signal<Set<string>>(new Set());
  readonly active = computed(() => this.points().filter((p) => p.status === 'active'));
  readonly rejected = computed(() => this.points().filter((p) => p.status === 'rejected'));
  readonly pasteSources = PASTE_SOURCES;
  pasteText = '';
  pasteSource = 'facebook';

  ngOnChanges(): void {
    this.load();
  }

  private load(): void {
    this.sales.contactPoints(this.opportunityId()).subscribe({
      next: (res) => { this.points.set(res.contactPoints); this.run.set(res.research); this.loading.set(false); },
      error: () => { this.loading.set(false); },
    });
  }

  kindLabel(kind: string): string { return KIND_LABELS[kind] ?? kind; }
  tone(confidence: string): string { return CONFIDENCE_TONES[confidence] ?? ''; }

  confidenceLabel(p: ContactPoint): string {
    if (p.confirmed) return 'Confirmed by hand';
    return CONFIDENCE_LABELS[p.confidence] ?? p.confidence;
  }

  display(p: ContactPoint): string {
    if (p.kind === 'email' || p.kind === 'phone') return p.label || p.value;
    if (p.kind === 'contact_form') return this.host(p.url || p.value) + (this.path(p.url) ? this.path(p.url) : '');
    return p.label || p.value.replace(/^https?:\/\/(www\.)?/, '');
  }

  href(p: ContactPoint): string | null {
    if (p.kind === 'email') return `mailto:${p.value}`;
    if (p.kind === 'phone') return `tel:${p.value}`;
    return this.safe(p.url || p.value) ? (p.url || p.value) : null;
  }

  safe(url: string | null): boolean { return Boolean(url && /^https?:\/\//i.test(url)); }

  host(url: string): string {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
  }

  private path(url: string | null): string {
    try { const p = new URL(url || '').pathname; return p === '/' ? '' : p; } catch { return ''; }
  }

  when(at: string): string { return new Date(at).toLocaleDateString(); }

  review(p: ContactPoint, action: 'confirm' | 'reject' | 'primary' | 'restore'): void {
    this.busy.set(true);
    this.error.set('');
    this.sales.reviewContactPoint(this.opportunityId(), p.id, action).subscribe({
      next: (res) => { this.busy.set(false); this.points.set(res.contactPoints); this.changed.emit(); },
      error: (err) => { this.busy.set(false); this.error.set(err.error?.message || 'Not saved — try again.'); },
    });
  }

  togglePaste(): void {
    this.pasting.set(!this.pasting());
    this.found.set(null);
    this.pasteText = '';
  }

  togglePick(i: PastedItem): void {
    const next = new Set(this.picked());
    const key = `${i.kind}:${i.value}`;
    if (next.has(key)) next.delete(key); else next.add(key);
    this.picked.set(next);
  }

  readPaste(): void {
    this.busy.set(true);
    this.error.set('');
    this.sales.pasteContactPoints(this.opportunityId(), { text: this.pasteText }).subscribe({
      next: (res) => {
        this.busy.set(false);
        this.found.set(res.found);
        this.picked.set(new Set(res.found.map((i) => `${i.kind}:${i.value}`)));
      },
      error: (err) => { this.busy.set(false); this.error.set(err.error?.message || 'Couldn’t read that — try again.'); },
    });
  }

  savePaste(): void {
    this.busy.set(true);
    this.error.set('');
    this.sales.pasteContactPoints(this.opportunityId(), {
      text: this.pasteText, save: true, keys: [...this.picked()], sourceType: this.pasteSource,
    }).subscribe({
      next: (res) => {
        this.busy.set(false);
        if (res.contactPoints) this.points.set(res.contactPoints);
        this.pasting.set(false);
        this.found.set(null);
        this.pasteText = '';
        this.changed.emit();
      },
      error: (err) => { this.busy.set(false); this.error.set(err.error?.message || 'Not saved — try again.'); },
    });
  }
}
