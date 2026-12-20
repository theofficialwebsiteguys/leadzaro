import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { SalesService } from '../../../core/services/sales.service';
import { KickoffAdmin, KickoffWorkStatus } from '../../../core/models/sales.model';

const PAYMENT_LABELS: Record<string, string> = {
  not_started: 'Not paid yet',
  checkout_open: 'Checkout opened, not paid yet',
  processing: 'Payment processing (waiting on Stripe)',
  paid: 'Paid',
  failed: 'Payment failed',
};

const WORK_OPTIONS: { key: KickoffWorkStatus; label: string }[] = [
  { key: 'ready_for_review', label: 'Ready for TWG’s initial review' },
  { key: 'in_review', label: 'TWG is reviewing' },
  { key: 'in_progress', label: 'Project underway' },
];

/**
 * The client's online project kickoff (ADR 0018), as the team sees it on the
 * lead and on onboarding: their own answers, files, what they want help
 * with or will send later, and payment and project status — kept apart.
 * Also creates a personalized kickoff link for a lead the team has spoken with.
 */
@Component({
  selector: 'app-kickoff-panel',
  standalone: true,
  imports: [DatePipe],
  host: { '[style.display]': "hidden() ? 'none' : null" },
  template: `
    @if (heading() && !hidden() && data()?.kickoff?.submittedAt) { <h2 class="panel-heading">{{ heading() }}</h2> }
    @if (loading() && !data()) {
      <div class="loading-state"><div class="spinner"></div><span>Loading kickoff…</span></div>
    } @else if (data()) {
      @let d = data()!;
      @let k = d.kickoff;
      @if (!k?.submittedAt && onlyIfSubmitted()) {
        <!-- Nothing to show: this client didn't use the online kickoff. -->
      } @else if (!k?.submittedAt) {
        <div class="muted-box">
          <p>The online kickoff lets a client share their details, upload files and start their monthly website subscription on their own — at <strong>/get-started/</strong> on the website.</p>
          @if (k?.invitation; as inv) {
            <p>A personalized link was created{{ inv.acceptedAt ? ' and used' : '' }} — it {{ expired(inv.expiresAt) ? 'expired' : 'expires' }} {{ inv.expiresAt | date: 'MMM d' }}.</p>
          }
          @if (canInvite() && d.siteConfigured) {
            <p>Spoken with them already? A personalized link pre-fills their business and contact details and shows the first conversation as done. It works once and expires; the link itself is never stored.</p>
            @if (inviteUrl(); as url) {
              <div class="invite">
                <input class="form-control" [value]="url" readonly aria-label="Personalized kickoff link" (focus)="$any($event.target).select()" />
                <button type="button" class="btn btn-outline btn-sm" (click)="copy(url)">{{ copied() ? 'Copied' : 'Copy' }}</button>
              </div>
              <p class="hint">Copy it now — it isn’t shown again. Expires {{ inviteExpires() | date: 'MMM d' }}.</p>
            } @else {
              <button type="button" class="btn btn-primary btn-sm" (click)="invite()" [disabled]="busy()">{{ busy() ? 'Creating…' : (k?.invitation ? 'Create a new kickoff link' : 'Create kickoff link') }}</button>
            }
          }
          @if (!d.siteConfigured) { <p class="hint">This isn’t switched on yet, because the website’s kickoff page isn’t live. Use a payment link under Offers &amp; payments instead.</p> }
          @if (error()) { <div class="alert alert-error">{{ error() }}</div> }
        </div>
      } @else if (k) {
        <div class="kickoff">
          <div class="statuses">
            <div class="status" [attr.data-state]="k.paymentStatus">
              <span class="lbl">Payment</span>
              <strong>{{ paymentLabel(k.paymentStatus) }}</strong>
              @if (k.paidAt) { <span class="line">{{ k.paidAt | date: 'MMM d, y, h:mm a' }}</span> }
            </div>
            <div class="status">
              <span class="lbl">Project</span>
              <strong>{{ k.workStatusLabel }}</strong>
              @if (k.workStatusChangedBy) { <span class="line">by {{ k.workStatusChangedBy.name }} · {{ k.workStatusChangedAt | date: 'MMM d' }}</span> }
              @if (k.paymentStatus === 'paid') {
                <label class="sr-only" for="kickoff-work">Project status</label>
                <select id="kickoff-work" class="form-select" [value]="k.workStatus" (change)="setWork($any($event.target).value)" [disabled]="busy()">
                  @for (o of workOptions; track o.key) { <option [value]="o.key">{{ o.label }}</option> }
                </select>
              }
            </div>
            <div class="status">
              <span class="lbl">Submitted</span>
              <strong>{{ k.submittedAt | date: 'MMM d, y' }}</strong>
              @if (k.conversationCompleted) { <span class="line">From a personalized link</span> }
              @if (k.lastClientUpdateAt) { <span class="line">Last client update {{ k.lastClientUpdateAt | date: 'MMM d, h:mm a' }}</span> }
              @if (k.clientConfirmationSentAt) { <span class="line">Confirmation emailed {{ k.clientConfirmationSentAt | date: 'MMM d' }}</span> }
            </div>
          </div>
          @if (error()) { <div class="alert alert-error">{{ error() }}</div> }

          <div class="cols">
            <section>
              <h4>What they told us</h4>
              <ul class="summary">@for (line of k.summary; track $index) { <li>{{ line }}</li> }</ul>
            </section>
            <section>
              @if (helpItems().length) {
                <h4>Wants help with</h4>
                <ul class="items">@for (i of helpItems(); track i.key + i.kind) { <li>{{ i.label }}</li> }</ul>
              }
              @if (laterItems().length) {
                <h4>Still to come</h4>
                <ul class="items">@for (i of laterItems(); track i.key + i.kind) { <li>{{ i.label }}@if (i.kind === 'upload') { <span class="muted"> (said they have it)</span> }</li> }</ul>
              }
              @if (k.requestedExtras.length) {
                <h4>Requested features — to discuss and quote</h4>
                <p class="muted">{{ k.requestedExtras.join(', ') }}</p>
                <p class="hint">Not included or authorized by selecting them.</p>
              }
              <h4>Files ({{ k.assets.length }})</h4>
              @if (k.assets.length) {
                <ul class="files">
                  @for (f of k.assets; track f.id) {
                    <li>@if (f.url) { <a [href]="f.url" target="_blank" rel="noopener">{{ f.originalName }}</a> } @else { {{ f.originalName }} }
                      <span class="muted">{{ f.kind }} · {{ size(f.sizeBytes) }}</span></li>
                  }
                </ul>
                <p class="hint">Download links expire after 15 minutes — reload to get fresh ones.</p>
              } @else { <p class="muted">None yet.</p> }
            </section>
          </div>
        </div>
      }
    } @else if (error()) {
      <div class="alert alert-error">{{ error() }}</div>
    }
  `,
  styles: [`
    .panel-heading { margin: 0 0 12px; font-size: 1rem; }
    .muted-box p { margin: 0 0 8px; } .muted-box p:last-child { margin-bottom: 0; }
    .invite { display: flex; gap: 8px; margin: 8px 0 4px; input { flex: 1; font-size: .8rem; } }
    .hint { font-size: .75rem; color: var(--text-muted); margin: 4px 0 0; }
    .muted { color: var(--text-muted); font-size: .8rem; }
    .statuses { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px;
      @media (max-width: 760px) { grid-template-columns: 1fr; } }
    .status { display: flex; flex-direction: column; gap: 4px; padding: 12px 14px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface, #fff);
      .lbl { font-size: .7rem; text-transform: uppercase; letter-spacing: .06em; color: var(--text-muted); font-weight: 600; }
      .line { font-size: .78rem; color: var(--text-muted); } select { margin-top: 6px; } }
    .status[data-state="paid"] { border-color: var(--success); }
    .status[data-state="failed"] { border-color: var(--danger, #c0392b); }
    .cols { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr); gap: 20px; @media (max-width: 960px) { grid-template-columns: 1fr; } }
    h4 { margin: 0 0 6px; font-size: .85rem; } section h4:not(:first-child) { margin-top: 14px; }
    .summary { list-style: none; padding: 0; margin: 0; font-size: .82rem; display: grid; gap: 4px; li { white-space: pre-line; overflow-wrap: anywhere; } }
    .items, .files { padding-left: 16px; margin: 0; font-size: .82rem; display: grid; gap: 3px; li { overflow-wrap: anywhere; } }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  `],
})
export class KickoffPanelComponent {
  private readonly sales = inject(SalesService);

  readonly opportunityId = input.required<string>();
  /** Whether this person may create kickoff links (payments.create). */
  readonly canInvite = input(true);
  /** Onboarding shows the panel only when the client actually used the kickoff. */
  readonly onlyIfSubmitted = input(false);
  readonly heading = input('');
  readonly hidden = computed(() => this.onlyIfSubmitted() && !this.data()?.kickoff?.submittedAt);

  readonly workOptions = WORK_OPTIONS;
  readonly data = signal<KickoffAdmin | null>(null);
  readonly loading = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly inviteUrl = signal('');
  readonly inviteExpires = signal<string | null>(null);
  readonly copied = signal(false);

  constructor() {
    effect(() => this.load(this.opportunityId()));
  }

  helpItems() {
    return (this.data()?.kickoff?.outstanding ?? []).filter((i) => i.kind === 'help');
  }

  laterItems() {
    return (this.data()?.kickoff?.outstanding ?? []).filter((i) => i.kind !== 'help');
  }

  paymentLabel(status: string): string {
    return PAYMENT_LABELS[status] ?? status;
  }

  expired(date: string): boolean {
    return new Date(date).getTime() < Date.now();
  }

  size(bytes: number): string {
    return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  load(id: string): void {
    this.loading.set(true);
    this.error.set('');
    this.sales.kickoff(id).subscribe({
      next: (d) => { this.data.set(d); this.loading.set(false); },
      error: (err) => { this.loading.set(false); this.error.set(err.error?.message || 'Couldn’t load the kickoff.'); },
    });
  }

  invite(): void {
    this.busy.set(true);
    this.error.set('');
    this.sales.createKickoffInvitation(this.opportunityId()).subscribe({
      next: (res) => {
        this.busy.set(false);
        this.inviteUrl.set(res.url);
        this.inviteExpires.set(res.expiresAt);
      },
      error: (err) => { this.busy.set(false); this.error.set(err.error?.message || 'Couldn’t create the link.'); },
    });
  }

  copy(url: string): void {
    navigator.clipboard?.writeText(url).then(() => {
      this.copied.set(true);
      setTimeout(() => this.copied.set(false), 2000);
    }).catch(() => null);
  }

  setWork(status: KickoffWorkStatus): void {
    this.busy.set(true);
    this.error.set('');
    this.sales.setKickoffWorkStatus(this.opportunityId(), status).subscribe({
      next: (d) => { this.busy.set(false); this.data.set(d); },
      error: (err) => { this.busy.set(false); this.error.set(err.error?.message || 'Not saved.'); },
    });
  }
}
