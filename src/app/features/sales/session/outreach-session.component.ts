import { Component, HostListener, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { catchError, forkJoin, of } from 'rxjs';
import { SalesService, actionKey } from '../../../core/services/sales.service';
import { ContactPoint, DraftAdjust, FollowUpDraft, IntroDraft, LeadReasons, QueueItem, ReasonPick, Workspace } from '../../../core/models/sales.model';
import { RelativeDayPipe } from '../shared/sales-format';
import { ComposerComponent } from '../workspace/composer.component';
import { IconComponent } from '../../../shared/icon/icon.component';
import { NavCountsService } from '../../../core/services/nav-counts.service';
import { CrmService } from '../../../core/services/crm.service';
import { beforeSignoff } from '../shared/before-signoff';
import { ReasonPickerComponent } from '../shared/reason-picker.component';
import { FindContactComponent } from '../shared/find-contact.component';

type ManualKind = 'facebook' | 'instagram' | 'contact_form';
type Channel = 'email' | ManualKind;
interface ManualChannel { kind: ManualKind; label: string; url: string; confirmed: boolean; point: ContactPoint }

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
  imports: [FormsModule, RouterLink, ComposerComponent, IconComponent, RelativeDayPipe, ReasonPickerComponent, FindContactComponent],
  template: `
    <div class="page session">
      <header class="runbar">
        <span class="run-title">{{ followUps ? 'Follow-ups' : 'Reach out' }}</span>
        <span class="run-progress" aria-hidden="true"><span [style.width.%]="progress()"></span></span>
        <span class="run-count">{{ sentCount() }} {{ followUps ? 'done' : 'sent' }}@if (remaining() !== null) { · {{ remaining() }} {{ followUps ? 'left' : 'more ready' }} }@if (pace(); as p) { · <span [class.pace-high]="p.sent >= p.limit * 0.8" title="Cold emails in the last 24 hours. Staying under this keeps your mailbox out of spam folders. Replies don’t count.">{{ p.sent }} of {{ p.limit }} emails today</span> }</span>
        <a routerLink="/app/my-work" class="btn btn-ghost btn-sm">Done for now</a>
      </header>

      @if (error()) { <div class="alert alert-error">{{ error() }} <button class="btn btn-ghost btn-sm" (click)="next()">Try again</button></div> }
      @if (notice()) { <div class="alert alert-success" role="status">{{ notice() }}</div> }

      @if (empty() && followUps) {
        <section class="card blank">
          <h2>No follow-ups due</h2>
          <p>Everyone you’ve contacted is waiting on their reply or scheduled for later. Leadzaro brings each one back when it’s time.</p>
          <div class="row"><a routerLink="/app/session" class="btn btn-primary"><lz-icon name="send" [size]="16" /> Reach out to new businesses</a><a routerLink="/app/my-work" class="btn btn-ghost">Back to Today</a></div>
        </section>
      } @else if (empty()) {
        <section class="card blank">
          <h2>Nothing ready right now</h2>
          <p>Every business with a way to reach it has been contacted or is still being researched.</p>
          @if (needsContact()) {
            <p class="needs-contact">{{ needsContact() }} business{{ needsContact() === 1 ? '' : 'es' }} you added need{{ needsContact() === 1 ? 's' : '' }} a way to reach them. Add an email or page and {{ needsContact() === 1 ? 'it comes' : 'they come' }} straight back here.</p>
          }
          <div class="row">
            @if (needsContact()) { <a routerLink="/app/leads" [queryParams]="{ contact: 'needs_contact', owner: 'me' }" class="btn btn-primary">Add contacts ({{ needsContact() }})</a> }
            <a routerLink="/app/search" class="btn" [class.btn-primary]="!needsContact()" [class.btn-outline]="needsContact()"><lz-icon name="search" [size]="16" /> Find more businesses</a>
            <a routerLink="/app/my-work" class="btn btn-ghost">Back to Today</a>
          </div>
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

              @if (fu(); as f) {
                <h3>Where it stands</h3>
                <p class="stand">{{ f.stepLabel }}</p>
                @if (f.lastTouch; as t) {
                  <p class="muted">Last: {{ channelName(t.channel) }} · {{ t.at | relativeDay }} · no reply yet</p>
                  @if (t.text) { <details class="last"><summary>What you sent</summary><p>{{ t.text }}</p></details> }
                }
              }

              @if (reasons()?.options?.length) {
                <h3>Reason for reaching out</h3>
                <p class="muted why-note">The message is built around this. Pick another and it’s rewritten.</p>
                <app-reason-picker [reasons]="reasons()" [busy]="drafting() || busy()" (picked)="pickReason($event)" />
              }
              @if (hasFound()) {
                <div class="review">
                  @if (reviewUrl(); as u) {
                    <input class="form-control" readonly [value]="u" aria-label="Free review link" (focus)="$any($event.target).select()" />
                    <button type="button" class="btn btn-outline btn-sm" (click)="copyText(u)">{{ reviewCopied() ? 'Copied' : 'Copy' }}</button>
                    <a class="btn btn-ghost btn-sm" [href]="u" target="_blank" rel="noopener">Preview</a>
                  } @else {
                    <button type="button" class="btn btn-ghost btn-sm" (click)="makeReview()" [disabled]="reviewBusy()" title="A one-page review of their online presence, in plain language, to paste into your message">{{ reviewBusy() ? 'Making it…' : '+ Free review link to share' }}</button>
                  }
                </div>
                @if (reviewNote()) { <p class="muted small">{{ reviewNote() }}</p> }
              }

              <h3>Reach them by</h3>
              <ul class="reach">
                @if (emailAddress(); as e) {
                  <li><span class="k">Email</span><span class="v">{{ e }}</span></li>
                }
                @for (m of manual(); track m.kind) {
                  <li><span class="k">{{ m.label }}</span><a class="v" [href]="m.url" target="_blank" rel="noopener">{{ m.confirmed ? 'Open' : 'Look at it' }} ↗</a>
                    @if (!m.confirmed && m.kind !== channel()) { <span class="unsure">check it’s theirs</span> }</li>
                }
                @if (one.business.phone) { <li><span class="k">Phone</span><span class="v">{{ one.business.phone }}</span></li> }
              </ul>
              @if (channels().length) {
                @if (finding()) {
                  <div class="add-way"><app-find-contact [opportunityId]="one.opportunity.id" [name]="one.business.name" [city]="one.business.city" [state]="one.business.state" (saved)="foundWay($event)">
                    <button type="button" class="btn btn-ghost btn-sm" (click)="finding.set(false)">Close</button></app-find-contact></div>
                } @else { <button type="button" class="add-link" (click)="finding.set(true)">+ Add another way to reach them</button> }
              }
              <a class="more" [routerLink]="['/app/leads', one.opportunity.id]">Details, evidence and edits →</a>
            </section>

            <!-- The message -->
            <section class="card msg">
              @if (channels().length) {
                <div class="tabs" role="tablist" aria-label="How to reach them">
                  @for (c of channels(); track c) {
                    <button type="button" role="tab" [class.on]="channel() === c" [attr.aria-selected]="channel() === c" (click)="channel.set(c)">{{ channelLabel(c) }}</button>
                  }
                </div>
              }

              @if (!channels().length) {
                <div class="no-way">
                  <h2>No way to reach them yet</h2>
                  <p class="muted">Find their page or email and they’re ready to contact, or send them back with the buttons below.</p>
                  <app-find-contact [opportunityId]="one.opportunity.id" [name]="one.business.name" [city]="one.business.city" [state]="one.business.state" (saved)="foundWay($event)" />
                </div>
              }
              @if (toCheck(); as p) {
                <div class="check" role="group" aria-label="Check this is theirs">
                  <div><strong>{{ p.kind === 'email' ? 'Is ' + p.value + ' theirs?' : 'Is this ' + channelLabel(channel()) + ' page theirs?' }}</strong>
                    <p>{{ p.evidence || 'Found by research, but not confirmed.' }}</p></div>
                  <div class="row">
                    @if (p.kind !== 'email' && p.url) { <a class="btn btn-outline btn-sm" [href]="p.url" target="_blank" rel="noopener">Look at it ↗</a> }
                    <button type="button" class="btn btn-primary btn-sm" (click)="check(p, 'confirm')" [disabled]="checking()">Yes, use it</button>
                    <button type="button" class="btn btn-ghost btn-sm" (click)="check(p, 'reject')" [disabled]="checking()">Not theirs</button>
                  </div>
                </div>
              }

              @if (drafting() && channels().length) {
                <p class="ai-line"><span class="spinner spinner-sm"></span> Writing a message for {{ one.business.name }}…</p>
              }
              @if (draft(); as d) {
                @if (!drafting() && channels().length) {
                  <div class="ai-line">
                    @if (d.origin === 'ai') { <span class="ai-badge">✨ Written by AI</span><span class="muted">around {{ reasonLabel() ? '“' + reasonLabel() + '”' : 'what we know' }}. Read it before sending.</span> }
                    @else { <span class="muted">Standard template (AI is off or over budget)</span> }
                    <span class="adjust">
                      @for (a of adjustments; track a.key) { <button type="button" class="chip" (click)="redraft(a.key)">{{ a.label }}</button> }
                      <button type="button" class="chip" (click)="redraft(null)">New version</button>
                    </span>
                  </div>
                  @for (warn of d.warnings; track warn) { <div class="alert alert-warning slim">{{ warn }}</div> }
                }
              }

              @if (!channels().length) {
                <!-- nothing to write to yet -->
              } @else if (channel() === 'email') {
                @if (draft(); as d) {
                  @for (v of [version()]; track v) {
                    <app-composer [ws]="one" [intro]="!followUps" [compact]="true" channel="email" [preset]="{ subject: d.subject, body: d.body }" [replyTo]="threadWith()" [addLine]="reviewLine()" [waitingFor]="toCheck()?.value ?? null" (sent)="sentEmail()" />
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
            @if (followUps) {
              <button type="button" class="btn btn-outline" (click)="snooze()" [disabled]="busy()">Snooze a week <kbd>W</kbd></button>
              <button type="button" class="btn btn-outline" (click)="theyReplied()" [disabled]="busy()">They replied</button>
              <button type="button" class="btn btn-outline danger" (click)="notInterested()" [disabled]="busy()">Not interested <kbd>X</kbd></button>
            } @else {
              <button type="button" class="btn btn-outline" (click)="needsResearch()" [disabled]="busy()">Needs research <kbd>R</kbd></button>
              <button type="button" class="btn btn-outline danger" (click)="notFit()" [disabled]="busy()">Not a fit <kbd>X</kbd></button>
            }
          </footer>
        }
      }
    </div>
  `,
  styles: [`
    .session { max-width: 1180px; display: flex; flex-direction: column; gap: 16px; }
    .runbar { margin-bottom: 0; }
    .pace-high { color: #B45309; font-weight: 600; }
    .layout { display: grid; grid-template-columns: minmax(0, 4fr) minmax(0, 7fr); gap: 16px; align-items: start;
      @media (max-width: 960px) { grid-template-columns: 1fr; } }
    .biz { padding: 22px 24px; display: flex; flex-direction: column;
      h1 { margin: 0; font-size: 1.4rem; line-height: 1.25; }
      h3 { margin: 20px 0 8px; font-size: .72rem; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--text-muted); } }
    .meta { margin: 4px 0 0; color: var(--text-secondary); font-size: .9rem; }
    .links { margin: 8px 0 0; display: flex; gap: 14px; font-size: .85rem; }
    .review { display: flex; gap: 6px; align-items: center; margin-top: 8px; }
    .review input { flex: 1; min-width: 0; font-size: .8rem; padding: 4px 8px; height: 30px; }
    .small { font-size: .8rem; margin-top: 4px; }
    .why-note { margin: 0 0 8px; }
    .unsure { margin-left: 8px; font-size: .72rem; color: var(--warning-text); background: var(--warning-bg); border-radius: 999px; padding: 1px 8px; }
    .reach { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; font-size: .9rem;
      li { display: flex; align-items: center; gap: 10px; } .k { width: 96px; flex: none; color: var(--text-muted); font-size: .8rem; } .v { overflow-wrap: anywhere; } }
    .add-way { margin-top: 12px; }
    .add-link { margin-top: 10px; align-self: flex-start; border: none; background: none; padding: 0; cursor: pointer; font: inherit; font-size: .82rem; color: var(--primary-dark); &:hover { text-decoration: underline; } }
    .check { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px; padding: 12px 14px; border-radius: 10px; background: var(--warning-bg); color: var(--warning-text); font-size: .875rem;
      > div:first-child { flex: 1; min-width: 220px; } strong { overflow-wrap: anywhere; } p { margin: 2px 0 0; font-size: .8rem; } .row { margin-top: 0; } }
    .no-way { display: flex; flex-direction: column; gap: 10px; padding-top: 14px; h2 { margin: 0; font-size: 1.05rem; } p { margin: 0; } }
    .more { margin-top: 20px; font-size: .82rem; }
    .stand { margin: 0 0 4px; font-weight: 600; color: var(--text-primary); }
    .last { margin-top: 6px; font-size: .84rem; summary { cursor: pointer; color: var(--primary); } p { margin: 6px 0 0; white-space: pre-wrap; color: var(--text-secondary); background: var(--bg); border-radius: 8px; padding: 8px 10px; } }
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
  private readonly crm = inject(CrmService);
  readonly reviewUrl = signal<string | null>(null);
  readonly reviewBusy = signal(false);
  readonly reviewCopied = signal(false);
  readonly reviewNote = signal('');
  readonly reviewLine = signal<string | null>(null);
  /** Follow-ups mode (V2 cadence): the businesses due a follow-up, one at a time, instead of new outreach. */
  readonly followUps = inject(ActivatedRoute).snapshot.data['mode'] === 'follow-ups';
  readonly fu = signal<FollowUpDraft | null>(null);
  private dueItems: QueueItem[] | null = null;
  private readonly done = new Set<string>();

  readonly adjustments: { key: DraftAdjust; label: string }[] = [
    { key: 'shorter', label: 'Shorter' }, { key: 'friendlier', label: 'Friendlier' }, { key: 'more_direct', label: 'More direct' },
  ];

  readonly ws = signal<Workspace | null>(null);
  readonly points = signal<ContactPoint[]>([]);
  /** The reasons on offer and the one the message is built around (ADR 0022). */
  readonly reasons = signal<LeadReasons | null>(null);
  readonly draft = signal<IntroDraft | null>(null);
  readonly drafting = signal(false);
  readonly version = signal(0);
  readonly remaining = signal<number | null>(null);
  readonly sentCount = signal(0);
  /** Cold emails in the last 24 h against the per-mailbox limit (server enforces it). */
  readonly pace = signal<{ sent: number; limit: number } | null>(null);
  /** Added businesses research couldn't find a way to reach: shown when the queue runs out (ADR 0021). */
  readonly needsContact = signal(0);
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

  /** The free review is built from what research found, so it needs something to show. */
  readonly hasFound = computed(() => (this.reasons()?.options ?? []).some((o) => o.source === 'found'));
  readonly reasonLabel = computed(() => { const r = this.reasons(); return r?.options.find((o) => o.key === r.selected)?.label ?? null; });

  readonly emailAddress = computed(() => {
    const w = this.ws();
    if (!w) return null;
    return best(this.points(), 'email')?.value || w.business.email || w.contacts.find((c) => c.email && !c.doNotContact)?.email || null;
  });

  readonly manual = computed<ManualChannel[]>(() => (['facebook', 'instagram', 'contact_form'] as ManualKind[]).flatMap((kind) => {
    const p = best(this.points(), kind);
    // Straight to the message box once it's known to be theirs; until then, the page itself so it can be checked.
    const confirmed = p?.confidence === 'confirmed';
    return p ? [{ kind, label: LABELS[kind], url: confirmed ? messageUrl(kind, p) : p.url || p.value, confirmed, point: p }] : [];
  }));

  /** Adding a way to reach them by hand, and saving "theirs" / "not theirs". */
  readonly finding = signal(false);
  readonly checking = signal(false);
  /** The address or page on the open tab, when nobody has said yet that it is theirs. */
  readonly toCheck = computed<ContactPoint | null>(() => {
    if (this.channel() !== 'email') return this.manual().find((m) => m.kind === this.channel() && !m.confirmed)?.point ?? null;
    const p = best(this.points(), 'email');
    // An address from their own website is already in use; only one that isn't waits for a yes.
    return p && p.confidence !== 'confirmed' && !p.isPrimary && p.value !== this.ws()?.business.email ? p : null;
  });

  /** Only the ways they can actually be reached, email first. */
  readonly channels = computed<Channel[]>(() => [...(this.emailAddress() ? ['email' as Channel] : []), ...this.manual().map((m) => m.kind)]);

  ngOnInit(): void {
    this.next();
    this.loadPace();
  }

  loadPace(): void {
    this.sales.sessionStatus().subscribe({
      next: (s) => {
        if (typeof s.emailLimit === 'number') this.pace.set({ sent: s.emailsSent ?? 0, limit: s.emailLimit });
        this.needsContact.set(s.needsContact ?? 0);
      },
      error: () => undefined,
    });
  }

  ngOnDestroy(): void {
    const id = this.ws()?.opportunity.id;
    if (id && !this.followUps) this.sales.sessionRelease(id).subscribe({ error: () => undefined });
  }

  @HostListener('document:keydown', ['$event'])
  onKey(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (!this.ws() || this.busy() || event.ctrlKey || event.metaKey || event.altKey) return;
    if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return;
    const key = event.key.toLowerCase();
    if (key === 's') { event.preventDefault(); this.skip(); }
    else if (key === 'x') { event.preventDefault(); if (this.followUps) this.notInterested(); else this.notFit(); }
    else if (key === 'r' && !this.followUps) { event.preventDefault(); this.needsResearch(); }
    else if (key === 'w' && this.followUps) { event.preventDefault(); this.snooze(); }
  }

  next(): void {
    this.error.set('');
    if (this.followUps) { this.nextDue(); return; }
    this.sales.sessionNext(this.skipped).subscribe({
      next: (res) => {
        this.remaining.set(res.remaining);
        if (!res.opportunityId) { this.reset(null); this.empty.set(true); this.loadPace(); this.busy.set(false); return; }
        this.open(res.opportunityId);
      },
      error: (e) => this.fail(e),
    });
  }

  /** Follow-ups: overdue first, then today's — the order the queue gives. */
  private nextDue(): void {
    if (!this.dueItems) {
      this.sales.queue({ reasons: ['overdue', 'due_today'] }).subscribe({
        next: (r) => { this.dueItems = r.items.filter((i) => ['overdue', 'due_today'].includes(i.reason)); this.nextDue(); },
        error: (e) => this.fail(e),
      });
      return;
    }
    const left = this.dueItems.filter((i) => !this.skipped.includes(i.opportunityId) && !this.done.has(i.opportunityId));
    this.remaining.set(Math.max(0, left.length - 1));
    if (!left.length) { this.remaining.set(0); this.reset(null); this.empty.set(true); this.loadPace(); this.busy.set(false); return; }
    this.open(left[0].opportunityId);
  }

  private open(id: string): void {
    // The reasons come first so they show while the message is being written.
    forkJoin({ w: this.sales.workspace(id), p: this.sales.contactPoints(id), r: this.sales.reasons(id, this.followUps).pipe(catchError(() => of(null))) }).subscribe({
      next: ({ w, p, r }) => {
        this.reset(w);
        this.points.set(p.contactPoints);
        this.reasons.set(r);
        this.channel.set(this.bestChannel());
        this.busy.set(false);
        this.loadDraft({});
      },
      error: (e) => this.fail(e),
    });
  }

  /** The AI message for every channel at once (saved on the server, so reopening is instant). */
  loadDraft(opts: { regenerate?: boolean; adjust?: DraftAdjust | null; reason?: ReasonPick }): void {
    const w = this.ws();
    if (!w) return;
    const before = this.reasons();
    // Show the new pick straight away; put the old one back if it can't be used.
    if (opts.reason && before) this.reasons.set({ ...before, selected: opts.reason.key });
    const failed = (e: { error?: { message?: string } }, fallback: string) => {
      if (this.ws()?.opportunity.id !== w.opportunity.id) return;
      this.drafting.set(false);
      if (opts.reason) this.reasons.set(before);
      this.error.set(e?.error?.message || fallback);
    };
    this.error.set('');
    this.drafting.set(true);
    if (this.followUps) {
      this.sales.draftFollowUp(w.opportunity.id, opts).subscribe({
        next: (f) => {
          if (this.ws()?.opportunity.id !== w.opportunity.id) return;
          const first = !this.fu();
          this.fu.set(f);
          if (f.reasons) this.reasons.set(f.reasons);
          this.useDraft({ subject: f.subject, body: f.body, evidence: [], warnings: f.warnings, contactId: null, origin: f.origin, channels: f.channels }, opts);
          // Start on the channel the sequence suggests (another one on the "try another way" step).
          if (first && (this.channels() as string[]).includes(f.suggestedChannel)) this.channel.set(f.suggestedChannel as Channel);
        },
        error: (e) => failed(e, 'The follow-up couldn’t be written — try again or write it yourself.'),
      });
      return;
    }
    this.sales.draftIntro(w.opportunity.id, null, opts).subscribe({
      next: (d) => {
        if (this.ws()?.opportunity.id !== w.opportunity.id) return;
        if (d.reasons) this.reasons.set(d.reasons);
        this.useDraft(d, opts);
      },
      error: (e) => failed(e, 'The message couldn’t be written — try again or write it yourself.'),
    });
  }

  private useDraft(d: IntroDraft, opts: { regenerate?: boolean; reason?: ReasonPick }): void {
    this.drafting.set(false);
    this.draft.set(d);
    this.version.update((v) => v + 1);
    const line = this.reviewLine();
    for (const kind of ['facebook', 'instagram', 'contact_form'] as ManualKind[]) {
      if (!opts.regenerate && !opts.reason && this.manualText[kind]?.trim()) continue;
      const text = d.channels?.[kind] ?? '';
      // A free review link already added stays in the rewritten message.
      this.manualText[kind] = text.trim() && line ? beforeSignoff(text, line) : text;
    }
  }

  /** Rewrites every message around another reason, or the person's own. */
  pickReason(reason: ReasonPick): void { this.loadDraft({ reason }); }

  /** A follow-up email continues the thread of the first email, when it was sent from Leadzaro. */
  threadWith(): { activityId: string; to: string | null } | null {
    const f = this.fu();
    return this.followUps && f?.replyToActivityId ? { activityId: f.replyToActivityId, to: f.to } : null;
  }

  channelName(c: string): string {
    return ({ email: 'Email', facebook: 'Facebook message', instagram: 'Instagram message', contact_form: 'Contact form', call: 'Call', sms: 'Text' } as Record<string, string>)[c] ?? c;
  }

  snooze(): void {
    const id = this.ws()?.opportunity.id;
    if (!id) return;
    this.busy.set(true);
    const at = new Date(Date.now() + 7 * 86400000).toISOString();
    this.sales.setNextAction(id, { at, type: 'follow_up', note: this.fu()?.stepLabel ?? 'Follow up' })
      .subscribe({ next: () => this.advance('Snoozed for a week.'), error: (e) => this.fail(e) });
  }

  theyReplied(): void {
    const id = this.ws()?.opportunity.id;
    if (!id) return;
    this.busy.set(true);
    this.sales.logOutcome(id, { channel: this.fu()?.lastTouch?.channel ?? 'other', outcome: 'replied', idempotencyKey: actionKey() })
      .subscribe({ next: () => this.advance('Logged — it’s waiting in Replies.'), error: (e) => this.fail(e) });
  }

  notInterested(): void {
    const id = this.ws()?.opportunity.id;
    if (!id) return;
    this.busy.set(true);
    this.sales.logOutcome(id, { channel: this.fu()?.lastTouch?.channel ?? 'other', outcome: 'not_interested', idempotencyKey: actionKey() })
      .subscribe({ next: () => this.advance('Marked not interested — no more follow-ups.'), error: (e) => this.fail(e) });
  }

  redraft(adjust: DraftAdjust | null): void { this.loadDraft({ regenerate: true, adjust }); }

  channelLabel(c: Channel): string { return c === 'email' ? 'Email' : LABELS[c]; }
  /** Start on a way we're sure of when there is one; otherwise the first there is. */
  private bestChannel(): Channel {
    const sure = this.channels().find((c) => (c === 'email' ? !this.unsureEmail() : this.manualFor(c)?.confirmed));
    return sure ?? this.channels()[0] ?? 'email';
  }

  private unsureEmail(): boolean {
    const p = best(this.points(), 'email');
    return Boolean(p && p.confidence !== 'confirmed' && !p.isPrimary && p.value !== this.ws()?.business.email);
  }

  check(p: ContactPoint, action: 'confirm' | 'reject'): void {
    const w = this.ws();
    if (!w || this.checking()) return;
    this.checking.set(true);
    this.sales.reviewContactPoint(w.opportunity.id, p.id, action).subscribe({
      next: (res) => { this.checking.set(false); if (this.ws()?.opportunity.id === w.opportunity.id) this.usePoints(res.contactPoints, action === 'reject'); },
      error: (e) => { this.checking.set(false); this.error.set(e?.error?.message || 'Couldn’t save that. Try again.'); },
    });
  }

  /** A way to reach them was pasted in: use it straight away. */
  foundWay(points: ContactPoint[]): void {
    const before = this.channels().length;
    this.usePoints(points, before === 0);
    if (this.channels().length) this.finding.set(false);
  }

  /** Takes the updated contact list, keeps the email field in step with it, and leaves a tab that no longer exists. */
  private usePoints(points: ContactPoint[], moveOn: boolean): void {
    this.points.set(points);
    const main = points.find((p) => p.kind === 'email' && p.status === 'active' && p.isPrimary)?.value ?? null;
    this.ws.update((w) => {
      if (!w) return w;
      const gone = points.some((p) => p.kind === 'email' && p.status === 'rejected' && p.value === w.business.email);
      return { ...w, business: { ...w.business, email: gone ? main : w.business.email || main } };
    });
    if (moveOn && (!this.channels().includes(this.channel()) || !this.channels().length)) this.channel.set(this.bestChannel());
  }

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
    this.loadPace();
    this.advance(this.followUps ? 'Follow-up sent. The next step is scheduled.' : 'Email sent. The first follow-up is scheduled.');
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
    // They looked at the page and sent the message there, so it's theirs.
    if (!m.confirmed) this.sales.reviewContactPoint(id, m.point.id, 'confirm').subscribe({ error: () => undefined });
    const text = (this.manualText[m.kind] ?? '').trim();
    this.sales.logOutcome(id, {
      channel: m.kind, outcome: 'sent', note: text ? `${m.label} message: ${text}`.slice(0, 5000) : `Sent a ${m.label} message`, idempotencyKey: actionKey(),
    }).subscribe({
      next: () => { this.sentCount.update((n) => n + 1); this.advance(`${m.label} message recorded.`); },
      error: (e) => this.fail(e),
    });
  }

  private advance(notice: string | null): void {
    const current = this.ws()?.opportunity.id;
    if (current && !this.skipped.includes(current)) this.done.add(current);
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
    this.reasons.set(null);
    this.draft.set(null);
    this.fu.set(null);
    this.manualText = {};
    this.opened.set(null);
    this.finding.set(false);
    this.checking.set(false);
    this.reviewUrl.set(null);
    this.reviewCopied.set(false);
    this.reviewNote.set('');
    this.reviewLine.set(null);
  }

  /** A shareable one-page review of their online presence (paste the link into the message). */
  makeReview(): void {
    const id = this.ws()?.opportunity.id;
    if (!id) return;
    this.reviewBusy.set(true);
    this.reviewNote.set('');
    this.crm.generateWebsiteAudit(id).subscribe({
      next: (res) => {
        this.reviewBusy.set(false);
        if (res.data.shareUrl) {
          const url = res.data.shareUrl;
          this.reviewUrl.set(url);
          // Added to every message (still editable); one click instead of copy-paste per channel.
          const line = `I put together a short, free review of what I noticed online — no strings attached: ${url}`;
          this.reviewLine.set(line);
          for (const kind of Object.keys(this.manualText) as ManualKind[]) {
            if ((this.manualText[kind] || '').trim()) this.manualText[kind] = beforeSignoff(this.manualText[kind]!, line);
          }
          this.reviewNote.set('Added to your message — edit or remove it there.');
        }
        else this.reviewNote.set('A review link was already made for them; it now shows the updated review. Lost it? Make a new one from the business page.');
      },
      error: (e) => { this.reviewBusy.set(false); this.reviewNote.set(e?.error?.message || 'The review couldn’t be made — try again.'); },
    });
  }

  copyText(text: string): void {
    navigator.clipboard?.writeText(text).then(() => this.reviewCopied.set(true), () => undefined);
  }

  private fail(e: { error?: { message?: string } }): void {
    this.busy.set(false);
    this.error.set(e?.error?.message || 'Something went wrong.');
  }
}
