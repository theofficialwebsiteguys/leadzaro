import { Component, HostListener, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { forkJoin } from 'rxjs';
import { SalesService, actionKey } from '../../../core/services/sales.service';
import { ContactPoint, DraftAdjust, Finding, IntroDraft, Workspace } from '../../../core/models/sales.model';
import { ComposerComponent } from '../workspace/composer.component';
import { IconComponent } from '../../../shared/icon/icon.component';
import { NavCountsService } from '../../../core/services/nav-counts.service';

type ManualKind = 'facebook' | 'instagram' | 'contact_form';
type Channel = 'email' | ManualKind;
interface ManualChannel { kind: ManualKind; label: string; url: string; confirmed: boolean }

const LABELS: Record<ManualKind, string> = { facebook: 'Facebook', instagram: 'Instagram', contact_form: 'Contact form' };
const RANK: Record<string, number> = { confirmed: 3, likely: 2, possible: 1 };

/** m.me / ig.me open the message box directly; anything else opens the page itself. */
function messageUrl(kind: ManualKind, point: ContactPoint): string {
  const url = point.url || point.value;
  if (kind === 'facebook') {
    const m = /facebook\.com\/(?!profile\.php|pages\/|people\/|pg\/)([\w.-]+)\/?(?:[?#].*)?$/i.exec(url)
      ?? /facebook\.com\/pg\/([\w.-]+)/i.exec(url);
    return m ? `https://m.me/${m[1]}` : url;
  }
  if (kind === 'instagram') {
    const m = /instagram\.com\/([\w.]+)\/?(?:[?#].*)?$/i.exec(url);
    return m ? `https://ig.me/m/${m[1]}` : url;
  }
  return url;
}

function best(points: ContactPoint[], kind: string): ContactPoint | undefined {
  return points.filter((p) => p.kind === kind && p.status === 'active')
    .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || (RANK[b.confidence] ?? 0) - (RANK[a.confidence] ?? 0))[0];
}

/**
 * Outreach session (Leadzaro V2, plan §4): one ready business at a time,
 * best first. The page shows only what's needed to reach out: who they are,
 * why, how to reach them and an AI-written message per channel. Opening one
 * claims it so nobody else contacts it. Email sends through Leadzaro;
 * Facebook, Instagram and contact forms are copied and opened for the person
 * to send, then confirmed — Leadzaro never sends those itself.
 * Keys: S skip, X not a fit, R needs research.
 */
@Component({
  selector: 'app-outreach-session',
  standalone: true,
  imports: [FormsModule, RouterLink, ComposerComponent, IconComponent],
  template: `
    <div class="page session">
      <header class="runbar">
        <span class="run-title">Reach out</span>
        <span class="run-progress" aria-hidden="true"><span [style.width.%]="progress()"></span></span>
        <span class="run-count">{{ sentCount() }} sent@if (remaining() !== null) { · {{ remaining() }} more ready }</span>
        <a routerLink="/app/my-work" class="btn btn-ghost btn-sm">Done for now</a>
      </header>

      @if (error()) { <div class="alert alert-error">{{ error() }} <button class="btn btn-ghost btn-sm" (click)="next()">Try again</button></div> }
      @if (notice()) { <div class="alert alert-success" role="status">{{ notice() }}</div> }

      @if (empty()) {
        <section class="card blank">
          <h2>Nothing ready right now</h2>
          <p>Every business with a way to reach it has been contacted or is waiting on research.</p>
          <div class="row"><a routerLink="/app/search" class="btn btn-primary"><lz-icon name="search" [size]="16" /> Find more businesses</a><a routerLink="/app/my-work" class="btn btn-ghost">Back to Today</a></div>
        </section>
      } @else if (!ws()) {
        <div class="loading-state"><div class="spinner"></div></div>
      }

      @if (ws(); as w) {
        @for (one of [w]; track one.opportunity.id) {
          <div class="layout">
            <!-- Who, why, how -->
            <section class="card biz">
              <h1>{{ one.business.name }}</h1>
              <p class="meta">{{ place(one) }}</p>
              <p class="links">
                @if (one.business.website) { <a [href]="one.business.website" target="_blank" rel="noopener">Website ↗</a> }
                @if (one.business.googleMapsUrl) { <a [href]="one.business.googleMapsUrl" target="_blank" rel="noopener">Google Maps ↗</a> }
              </p>

              <h3>Why reach out</h3>
              @if (reasons().length) {
                <ul class="why">
                  @for (f of reasons(); track f.id) {
                    <li>{{ f.label }}@if (f.confidence === 'possible' && f.status !== 'confirmed') { <span class="unsure">not confirmed</span> }</li>
                  }
                </ul>
              } @else { <p class="muted">Nothing specific found yet — the message will be general.</p> }

              <h3>Reach them by</h3>
              <ul class="reach">
                @if (emailAddress(); as e) { <li><span class="k">Email</span><span class="v">{{ e }}</span></li> }
                @for (m of manual(); track m.kind) {
                  <li><span class="k">{{ m.label }}</span><a class="v" [href]="m.url" target="_blank" rel="noopener">Open ↗</a>@if (!m.confirmed) { <span class="unsure">check it’s theirs</span> }</li>
                }
                @if (one.business.phone) { <li><span class="k">Phone</span><span class="v">{{ one.business.phone }}</span></li> }
              </ul>
              <a class="more" [routerLink]="['/app/leads', one.opportunity.id]">Details, evidence and edits →</a>
            </section>

            <!-- The message -->
            <section class="card msg">
              <div class="tabs" role="tablist" aria-label="How to reach them">
                @for (c of channels(); track c) {
                  <button type="button" role="tab" [class.on]="channel() === c" [attr.aria-selected]="channel() === c" (click)="channel.set(c)">{{ channelLabel(c) }}</button>
                }
              </div>

              @if (drafting()) {
                <p class="ai-line"><span class="spinner spinner-sm"></span> Writing a message for {{ one.business.name }}…</p>
              }
              @if (draft(); as d) {
                @if (!drafting()) {
                  <div class="ai-line">
                    @if (d.origin === 'ai') { <span class="ai-badge">✨ Written by AI</span><span class="muted">from what we found — read it before sending</span> }
                    @else { <span class="muted">Standard template (AI is off or over budget)</span> }
                    <span class="adjust">
                      @for (a of adjustments; track a.key) { <button type="button" class="chip" (click)="redraft(a.key)">{{ a.label }}</button> }
                      <button type="button" class="chip" (click)="redraft(null)">New version</button>
                    </span>
                  </div>
                  @for (warn of d.warnings; track warn) { <div class="alert alert-warning slim">{{ warn }}</div> }
                }
              }

              @if (channel() === 'email') {
                @if (draft(); as d) {
                  @for (v of [version()]; track v) {
                    <app-composer [ws]="one" [intro]="true" [compact]="true" channel="email" [preset]="{ subject: d.subject, body: d.body }" (sent)="sentEmail()" />
                  }
                }
              } @else {
                @if (manualFor(channel()); as m) {
                  <textarea class="form-control" rows="8" [(ngModel)]="manualText[m.kind]" [attr.aria-label]="m.label + ' message'" [placeholder]="drafting() ? '' : 'Write a short, friendly message.'"></textarea>
                  <div class="send-row">
                    <span class="muted">{{ opened() === m.kind ? 'Paste it on their page and send it there, then confirm.' : 'Copies the message and opens their ' + m.label + ' so you can paste and send it.' }}</span>
                    @if (opened() === m.kind) {
                      <button type="button" class="btn btn-ghost" (click)="copyOpen(m)">Open again</button>
                      <button type="button" class="btn btn-primary" (click)="sentManual(m)" [disabled]="busy()">I sent it</button>
                    } @else {
                      <button type="button" class="btn btn-primary" (click)="copyOpen(m)" [disabled]="!(manualText[m.kind] || '').trim()">Copy &amp; open {{ m.label }}</button>
                    }
                  </div>
                }
              }
            </section>
          </div>

          <footer class="actions">
            <button type="button" class="btn btn-outline" (click)="skip()" [disabled]="busy()">Skip for now <kbd>S</kbd></button>
            <button type="button" class="btn btn-outline" (click)="needsResearch()" [disabled]="busy()">Needs research <kbd>R</kbd></button>
            <button type="button" class="btn btn-outline danger" (click)="notFit()" [disabled]="busy()">Not a fit <kbd>X</kbd></button>
          </footer>
        }
      }
    </div>
  `,
  styles: [`
    .session { max-width: 1180px; display: flex; flex-direction: column; gap: 16px; }
    .runbar { margin-bottom: 0; }
    .layout { display: grid; grid-template-columns: minmax(0, 4fr) minmax(0, 7fr); gap: 16px; align-items: start;
      @media (max-width: 960px) { grid-template-columns: 1fr; } }
    .biz { padding: 22px 24px; display: flex; flex-direction: column;
      h1 { margin: 0; font-size: 1.4rem; line-height: 1.25; }
      h3 { margin: 20px 0 8px; font-size: .72rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--text-muted); } }
    .meta { margin: 4px 0 0; color: var(--text-secondary); font-size: .9rem; }
    .links { margin: 8px 0 0; display: flex; gap: 14px; font-size: .85rem; }
    .why { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; font-size: .92rem; color: var(--text-primary); }
    .unsure { margin-left: 8px; font-size: .72rem; color: var(--warning-text); background: var(--warning-bg); border-radius: 999px; padding: 1px 8px; }
    .reach { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; font-size: .9rem;
      li { display: flex; align-items: center; gap: 10px; } .k { width: 96px; flex: none; color: var(--text-muted); font-size: .8rem; } .v { overflow-wrap: anywhere; } }
    .more { margin-top: 20px; font-size: .82rem; }
    .msg { padding: 8px 24px 22px; display: flex; flex-direction: column; gap: 14px; }
    .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--border);
      button { border: none; background: none; padding: 12px 14px; cursor: pointer; font: inherit; font-size: .9rem; color: var(--text-muted); border-bottom: 2px solid transparent; margin-bottom: -1px; }
      button.on { color: var(--text-primary); border-bottom-color: var(--primary); font-weight: 600; } }
    .ai-line { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 0; font-size: .82rem; }
    .ai-badge { background: var(--primary-50); color: var(--primary-dark); font-weight: 600; border-radius: 999px; padding: 3px 10px; }
    .adjust { margin-left: auto; display: inline-flex; gap: 6px; flex-wrap: wrap; }
    .chip { border: 1px solid var(--border); background: var(--card); border-radius: 999px; padding: 3px 10px; font: inherit; font-size: .78rem; cursor: pointer; color: var(--text-secondary);
      &:hover { border-color: var(--primary-light); color: var(--primary-dark); } }
    .slim { padding: 8px 12px; font-size: .82rem; margin: 0; }
    .send-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: flex-end; .muted { flex: 1; min-width: 200px; } }
    .muted { color: var(--text-muted); font-size: .82rem; }
    .actions { display: flex; gap: 10px; flex-wrap: wrap; }
    .danger { color: var(--danger); }
    kbd { font-size: .68rem; border: 1px solid var(--border); border-radius: 4px; padding: 0 5px; margin-left: 6px; color: var(--text-muted); background: var(--bg-2); }
    .blank { padding: 28px; display: flex; flex-direction: column; gap: 10px; h2 { margin: 0; } p { margin: 0; color: var(--text-secondary); } }
    .row { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 6px; }
  `],
})
export class OutreachSessionComponent implements OnInit, OnDestroy {
  private readonly sales = inject(SalesService);
  private readonly navCounts = inject(NavCountsService);

  readonly adjustments: { key: DraftAdjust; label: string }[] = [
    { key: 'shorter', label: 'Shorter' }, { key: 'friendlier', label: 'Friendlier' }, { key: 'more_direct', label: 'More direct' },
  ];

  readonly ws = signal<Workspace | null>(null);
  readonly points = signal<ContactPoint[]>([]);
  readonly findings = signal<Finding[]>([]);
  readonly draft = signal<IntroDraft | null>(null);
  readonly drafting = signal(false);
  readonly version = signal(0);
  readonly remaining = signal<number | null>(null);
  readonly sentCount = signal(0);
  readonly busy = signal(false);
  readonly empty = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly channel = signal<Channel>('email');
  readonly opened = signal<ManualKind | null>(null);
  manualText: Record<string, string> = {};
  private readonly skipped: string[] = [];

  /** How far through this session's businesses: sent out of sent + still ready. */
  readonly progress = computed(() => {
    const total = this.sentCount() + (this.remaining() ?? 0);
    return total ? Math.round((this.sentCount() / total) * 100) : 0;
  });

  /** The top reasons in plain words: open findings, strongest first. */
  readonly reasons = computed(() => this.findings().filter((f) => f.status !== 'dismissed').sort((a, b) => b.priority - a.priority).slice(0, 3));

  readonly emailAddress = computed(() => {
    const w = this.ws();
    if (!w) return null;
    return best(this.points(), 'email')?.value || w.business.email || w.contacts.find((c) => c.email && !c.doNotContact)?.email || null;
  });

  readonly manual = computed<ManualChannel[]>(() => (['facebook', 'instagram', 'contact_form'] as ManualKind[]).flatMap((kind) => {
    const p = best(this.points(), kind);
    return p ? [{ kind, label: LABELS[kind], url: messageUrl(kind, p), confirmed: p.confidence === 'confirmed' }] : [];
  }));

  /** Only the ways they can actually be reached, email first. */
  readonly channels = computed<Channel[]>(() => [...(this.emailAddress() ? ['email' as Channel] : []), ...this.manual().map((m) => m.kind)]);

  ngOnInit(): void { this.next(); }

  ngOnDestroy(): void {
    const id = this.ws()?.opportunity.id;
    if (id) this.sales.sessionRelease(id).subscribe({ error: () => undefined });
  }

  @HostListener('document:keydown', ['$event'])
  onKey(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (!this.ws() || this.busy() || event.ctrlKey || event.metaKey || event.altKey) return;
    if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return;
    const key = event.key.toLowerCase();
    if (key === 's') { event.preventDefault(); this.skip(); }
    else if (key === 'x') { event.preventDefault(); this.notFit(); }
    else if (key === 'r') { event.preventDefault(); this.needsResearch(); }
  }

  next(): void {
    this.error.set('');
    this.sales.sessionNext(this.skipped).subscribe({
      next: (res) => {
        this.remaining.set(res.remaining);
        if (!res.opportunityId) { this.reset(null); this.empty.set(true); this.busy.set(false); return; }
        const id = res.opportunityId;
        forkJoin({ w: this.sales.workspace(id), p: this.sales.contactPoints(id), f: this.sales.findings(id) }).subscribe({
          next: ({ w, p, f }) => {
            this.reset(w);
            this.points.set(p.contactPoints);
            this.findings.set(f.findings);
            this.channel.set(this.channels()[0] ?? 'email');
            this.busy.set(false);
            this.loadDraft({});
          },
          error: (e) => this.fail(e),
        });
      },
      error: (e) => this.fail(e),
    });
  }

  /** The AI message for every channel at once (saved on the server, so reopening is instant). */
  loadDraft(opts: { regenerate?: boolean; adjust?: DraftAdjust | null }): void {
    const w = this.ws();
    if (!w) return;
    this.drafting.set(true);
    this.sales.draftIntro(w.opportunity.id, null, opts).subscribe({
      next: (d) => {
        if (this.ws()?.opportunity.id !== w.opportunity.id) return;
        this.drafting.set(false);
        this.draft.set(d);
        this.version.update((v) => v + 1);
        for (const kind of ['facebook', 'instagram', 'contact_form'] as ManualKind[]) {
          if (opts.regenerate || !this.manualText[kind]?.trim()) this.manualText[kind] = d.channels?.[kind] ?? '';
        }
      },
      error: (e) => { this.drafting.set(false); this.error.set(e?.error?.message || 'The message couldn’t be written — try again or write it yourself.'); },
    });
  }

  redraft(adjust: DraftAdjust | null): void { this.loadDraft({ regenerate: true, adjust }); }

  channelLabel(c: Channel): string { return c === 'email' ? 'Email' : LABELS[c]; }
  manualFor(c: Channel): ManualChannel | undefined { return this.manual().find((m) => m.kind === c); }

  place(w: Workspace): string {
    return [w.business.category, [w.business.city, w.business.state].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
  }

  skip(): void {
    const id = this.ws()?.opportunity.id;
    if (!id) return;
    this.skipped.push(id);
    this.advance(null);
  }

  needsResearch(): void {
    const id = this.ws()?.opportunity.id;
    if (!id) return;
    this.busy.set(true);
    this.sales.sessionNeedsResearch(id).subscribe({ next: () => this.advance('Sent back to research.'), error: (e) => this.fail(e) });
  }

  notFit(): void {
    const id = this.ws()?.opportunity.id;
    if (!id) return;
    this.busy.set(true);
    this.sales.logOutcome(id, { channel: 'other', outcome: 'not_a_fit', idempotencyKey: actionKey() })
      .subscribe({ next: () => this.advance('Marked not a fit.'), error: (e) => this.fail(e) });
  }

  sentEmail(): void {
    this.sentCount.update((n) => n + 1);
    this.advance('Email sent.');
  }

  copyOpen(m: ManualChannel): void {
    // Open inside the click so the browser allows the new tab.
    window.open(m.url, '_blank', 'noopener');
    this.opened.set(m.kind);
    const text = this.manualText[m.kind] ?? '';
    if (text) navigator.clipboard?.writeText(text).catch(() => this.error.set('Couldn’t copy — select the message and copy it yourself.'));
  }

  sentManual(m: ManualChannel): void {
    const id = this.ws()?.opportunity.id;
    if (!id) return;
    this.busy.set(true);
    const text = (this.manualText[m.kind] ?? '').trim();
    this.sales.logOutcome(id, {
      channel: m.kind, outcome: 'sent', note: text ? `${m.label} message: ${text}`.slice(0, 5000) : `Sent a ${m.label} message`, idempotencyKey: actionKey(),
    }).subscribe({
      next: () => { this.sentCount.update((n) => n + 1); this.advance(`${m.label} message recorded.`); },
      error: (e) => this.fail(e),
    });
  }

  private advance(notice: string | null): void {
    this.navCounts.refresh(true);
    this.notice.set(notice ?? '');
    if (notice) setTimeout(() => { if (this.notice() === notice) this.notice.set(''); }, 3000);
    this.ws.set(null);
    this.next();
  }

  private reset(w: Workspace | null): void {
    this.ws.set(w);
    this.empty.set(false);
    this.points.set([]);
    this.findings.set([]);
    this.draft.set(null);
    this.manualText = {};
    this.opened.set(null);
  }

  private fail(e: { error?: { message?: string } }): void {
    this.busy.set(false);
    this.error.set(e?.error?.message || 'Something went wrong.');
  }
}
