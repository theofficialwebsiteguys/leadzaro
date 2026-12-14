import { Component, HostListener, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { SalesService, actionKey } from '../../../core/services/sales.service';
import { ContactPoint, IntroDraft, Workspace } from '../../../core/models/sales.model';
import { ComposerComponent } from '../workspace/composer.component';
import { ContactMethodsComponent } from '../workspace/contact-methods.component';
import { OpportunitiesComponent } from '../workspace/opportunities.component';
import { IconComponent } from '../../../shared/icon/icon.component';

type ManualKind = 'facebook' | 'instagram' | 'contact_form';
interface ManualChannel { kind: ManualKind; label: string; url: string; confidence: string; text: string }

const LABELS: Record<ManualKind, string> = { facebook: 'Facebook', instagram: 'Instagram', contact_form: 'Contact form' };
const RANK: Record<string, number> = { confirmed: 3, likely: 2, possible: 1 };

/** m.me / ig.me open the message box directly; anything else opens the page itself. */
function messageUrl(kind: ManualKind, point: ContactPoint): string {
  const url = point.url || point.value;
  if (kind === 'facebook') {
    const m = /facebook\.com\/(?!profile\.php|pages\/|people\/)([A-Za-z0-9.\-_]+)\/?(?:[?#].*)?$/i.exec(url);
    return m ? `https://m.me/${m[1]}` : url;
  }
  if (kind === 'instagram') {
    const m = /instagram\.com\/([A-Za-z0-9._]+)\/?(?:[?#].*)?$/i.exec(url);
    return m ? `https://ig.me/m/${m[1]}` : url;
  }
  return url;
}

/**
 * Outreach session (Leadzaro V2 Phase 3, plan §4): ready businesses one at a
 * time, best first. Opening one claims it so nobody else contacts it.
 * Email sends through the composer; Facebook, Instagram and contact forms
 * are copied and opened for the person to send, then confirmed by them —
 * Leadzaro never sends those itself. Keys: S skip, X not a fit, R needs research.
 */
@Component({
  selector: 'app-outreach-session',
  standalone: true,
  imports: [FormsModule, RouterLink, ComposerComponent, ContactMethodsComponent, OpportunitiesComponent, IconComponent],
  template: `
    <div class="session">
      <header class="top">
        <div>
          <p class="eyebrow">Outreach session</p>
          <h1>@if (ws(); as w) { {{ w.business.name }} } @else if (empty()) { Nothing ready right now } @else { Finding the next business… }</h1>
          @if (ws(); as w) { <p class="where">{{ place(w) }}@if (w.business.website) { · <a [href]="w.business.website" target="_blank" rel="noopener">website</a> }@if (w.business.googleMapsUrl) { · <a [href]="w.business.googleMapsUrl" target="_blank" rel="noopener">map</a> }</p> }
        </div>
        <div class="tally">
          <span><strong>{{ sentCount() }}</strong> sent</span>
          @if (remaining() !== null) { <span><strong>{{ remaining() }}</strong> more ready</span> }
        </div>
      </header>

      @if (error()) { <div class="alert alert-error">{{ error() }} <button class="btn btn-ghost btn-sm" (click)="next()">Try again</button></div> }
      @if (notice()) { <div class="alert alert-success" role="status">{{ notice() }}</div> }

      @if (empty()) {
        <section class="card blank">
          <p>Every business with a way to reach it has been contacted or is waiting on research.</p>
          <div class="row"><a routerLink="/app/search" class="btn btn-primary"><lz-icon name="search" [size]="16" /> Find more businesses</a><a routerLink="/app/my-work" class="btn btn-ghost">Back to Today</a></div>
        </section>
      } @else if (loading() && !ws()) {
        <div class="loading-state"><div class="spinner"></div></div>
      }

      @if (ws(); as w) {
        @for (one of [w]; track one.opportunity.id) {
          @if (reasons().length) { <p class="why"><strong>Why now:</strong> {{ reasons().join(' · ') }}</p> }
          <div class="grid">
            <div class="left">
              <app-opportunities [opportunityId]="one.opportunity.id" [canEdit]="one.permissions.editBusiness" />
              <app-contact-methods [opportunityId]="one.opportunity.id" [canEdit]="one.permissions.editBusiness" (changed)="loadPoints(one.opportunity.id)" />
            </div>
            <div class="right card">
              <div class="tabs" role="tablist">
                <button type="button" role="tab" [class.on]="tab() === 'email'" (click)="tab.set('email')">Email</button>
                @for (m of manual(); track m.kind) {
                  <button type="button" role="tab" [class.on]="tab() === m.kind" (click)="tab.set(m.kind)">{{ m.label }}</button>
                }
              </div>
              <div [hidden]="tab() !== 'email'">
                <app-composer [ws]="one" [intro]="true" channel="email" (sent)="sentEmail()" (drafted)="onDrafted($event)" (closed)="skip()" />
              </div>
              @for (m of manual(); track m.kind) {
                @if (tab() === m.kind) {
                  <div class="manual">
                    @if (m.confidence !== 'confirmed') { <div class="alert alert-warning">This {{ m.label }} {{ m.kind === 'contact_form' ? 'form' : 'profile' }} isn’t confirmed as theirs ({{ m.confidence }}). Check it’s the right business before you send.</div> }
                    <label class="form-label" [for]="'msg-' + m.kind">Message</label>
                    <textarea class="form-control" rows="7" [id]="'msg-' + m.kind" [(ngModel)]="manualText[m.kind]" [placeholder]="m.text ? '' : 'Write a short message — the draft appears here once the email draft is ready.'"></textarea>
                    <div class="row">
                      <button type="button" class="btn btn-outline" (click)="copyOpen(m)" [disabled]="busy()">{{ copiedKind() === m.kind ? 'Copied — opening…' : 'Copy & open ' + m.label }}</button>
                      <button type="button" class="btn btn-primary" (click)="sentManual(m)" [disabled]="busy() || opened() !== m.kind">I sent it</button>
                    </div>
                    <p class="form-hint">Paste and send it yourself on their page, then press “I sent it”. Leadzaro never sends these for you.</p>
                  </div>
                }
              }
            </div>
          </div>
          <footer class="bar">
            <button type="button" class="btn btn-ghost" (click)="skip()" [disabled]="busy()" title="Skip for now (S)">Skip <kbd>S</kbd></button>
            <button type="button" class="btn btn-ghost" (click)="needsResearch()" [disabled]="busy()" title="Send back to research (R)">Needs research <kbd>R</kbd></button>
            <button type="button" class="btn btn-ghost danger" (click)="notFit()" [disabled]="busy()" title="Not a fit (X)">Not a fit <kbd>X</kbd></button>
            <a class="btn btn-ghost" [routerLink]="['/app/leads', one.opportunity.id]">Open full lead</a>
          </footer>
        }
      }
    </div>
  `,
  styles: [`
    .session { display: flex; flex-direction: column; gap: 14px; max-width: 1280px; }
    .top { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; flex-wrap: wrap; }
    .eyebrow { margin: 0; font-size: .75rem; text-transform: uppercase; letter-spacing: .06em; color: var(--text-muted); }
    h1 { margin: 2px 0; font-size: 1.5rem; }
    .where { margin: 0; color: var(--text-secondary); font-size: .875rem; }
    .tally { display: flex; gap: 14px; font-size: .875rem; color: var(--text-secondary); }
    .why { margin: 0; font-size: .875rem; color: var(--text-secondary); }
    .grid { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 7fr); gap: 14px; align-items: start; @media (max-width: 960px) { grid-template-columns: 1fr; } }
    .left { display: flex; flex-direction: column; gap: 14px; }
    .right { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
    .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--border); flex-wrap: wrap;
      button { border: none; background: none; padding: 8px 12px; cursor: pointer; font: inherit; font-size: .875rem; color: var(--text-secondary); border-bottom: 2px solid transparent; margin-bottom: -1px; }
      button.on { color: var(--text-primary); border-bottom-color: var(--primary); font-weight: 600; } }
    .manual { display: flex; flex-direction: column; gap: 10px; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; }
    .bar { display: flex; gap: 8px; flex-wrap: wrap; position: sticky; bottom: 0; background: var(--bg, #fff); padding: 10px 0; border-top: 1px solid var(--border); }
    .danger { color: var(--danger, #b42318); }
    kbd { font-size: .7rem; border: 1px solid var(--border); border-radius: 4px; padding: 0 4px; margin-left: 4px; color: var(--text-muted); }
    .blank { padding: 20px; display: flex; flex-direction: column; gap: 12px; }
  `],
})
export class OutreachSessionComponent implements OnInit, OnDestroy {
  private readonly sales = inject(SalesService);

  readonly ws = signal<Workspace | null>(null);
  readonly points = signal<ContactPoint[]>([]);
  readonly channelDrafts = signal<IntroDraft['channels']>(null);
  readonly reasons = signal<string[]>([]);
  readonly remaining = signal<number | null>(null);
  readonly sentCount = signal(0);
  readonly loading = signal(false);
  readonly busy = signal(false);
  readonly empty = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly tab = signal<'email' | ManualKind>('email');
  readonly opened = signal<ManualKind | null>(null);
  readonly copiedKind = signal<ManualKind | null>(null);
  manualText: Record<string, string> = {};
  private readonly skipped: string[] = [];

  /** The best active Facebook / Instagram / contact form for this business, with its draft. */
  readonly manual = computed<ManualChannel[]>(() => {
    const drafts = this.channelDrafts();
    return (['facebook', 'instagram', 'contact_form'] as ManualKind[]).flatMap((kind) => {
      const best = this.points().filter((p) => p.kind === kind && p.status === 'active')
        .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || (RANK[b.confidence] ?? 0) - (RANK[a.confidence] ?? 0))[0];
      if (!best) return [];
      return [{ kind, label: LABELS[kind], url: messageUrl(kind, best), confidence: best.confidence, text: drafts?.[kind] ?? '' }];
    });
  });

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
    this.loading.set(true);
    this.error.set('');
    this.sales.sessionNext(this.skipped).subscribe({
      next: (res) => {
        this.remaining.set(res.remaining);
        if (!res.opportunityId) {
          this.reset(null);
          this.empty.set(true);
          this.loading.set(false);
          return;
        }
        this.reasons.set(res.reasons ?? []);
        const id = res.opportunityId;
        this.sales.workspace(id).subscribe({
          next: (w) => { this.reset(w); this.loadPoints(id); this.loading.set(false); this.busy.set(false); },
          error: (e) => this.fail(e),
        });
      },
      error: (e) => this.fail(e),
    });
  }

  /** Fills each manual channel's message from the fresh draft, unless the person already wrote one. */
  onDrafted(channels: IntroDraft['channels']): void {
    this.channelDrafts.set(channels);
    for (const kind of ['facebook', 'instagram', 'contact_form'] as ManualKind[]) {
      if (channels?.[kind] && !this.manualText[kind]?.trim()) this.manualText[kind] = channels[kind];
    }
  }

  loadPoints(id: string): void {
    this.sales.contactPoints(id).subscribe({ next: (r) => this.points.set(r.contactPoints), error: () => undefined });
  }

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
    const text = this.manualText[m.kind] ?? '';
    // Open first, inside the click, so the browser doesn't block the new tab.
    window.open(m.url, '_blank', 'noopener');
    this.opened.set(m.kind);
    if (text) {
      navigator.clipboard?.writeText(text).then(
        () => { this.copiedKind.set(m.kind); setTimeout(() => this.copiedKind.set(null), 2500); },
        () => this.error.set('Couldn’t copy — select the message and copy it yourself.'),
      );
    }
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
    this.notice.set(notice ?? '');
    if (notice) setTimeout(() => { if (this.notice() === notice) this.notice.set(''); }, 3000);
    this.next();
  }

  private reset(w: Workspace | null): void {
    this.ws.set(w);
    this.empty.set(false);
    this.points.set([]);
    this.channelDrafts.set(null);
    this.manualText = {};
    this.tab.set('email');
    this.opened.set(null);
    this.copiedKind.set(null);
  }

  private fail(e: { error?: { message?: string } }): void {
    this.busy.set(false);
    this.loading.set(false);
    this.error.set(e?.error?.message || 'Something went wrong.');
  }
}
