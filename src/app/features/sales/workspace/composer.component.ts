import { Component, ElementRef, OnInit, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { beforeSignoff } from '../shared/before-signoff';
import { FormsModule } from '@angular/forms';
import { DatePipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { SalesService, actionKey } from '../../../core/services/sales.service';
import { SettingsService } from '../../../core/services/settings.service';
import { DraftAdjust, IntroDraft, LeadReasons, MessageTemplate, PreviousEmail, ReasonPick, TEMPLATE_CATEGORIES, UserRef, Workspace } from '../../../core/models/sales.model';
import { suggestDate, toLocalInput } from '../shared/sales-format';
import { ReasonPickerComponent } from '../shared/reason-picker.component';

const PLACEHOLDER = /\{\{\s*([a-z_]+)\s*\}\}/g;
const BILLING_WORDS: Record<string, string> = { one_time: ' one-time', monthly: '/month', yearly: '/year' };

function price(cents: number | null, billing: string | null): string {
  if (cents === null || cents === undefined) return '';
  const amount = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);
  return ` — ${amount}${BILLING_WORDS[billing ?? ''] ?? ''}`;
}

/**
 * Email / text composer (ADR 0011). Sends through Leadzaro only when the
 * channel is connected and the salesperson presses Send; otherwise it
 * opens their own app and they confirm it was sent. Unfilled
 * {{placeholders}} block sending, and the draft survives a failure or a
 * closed dialog.
 */
@Component({
  selector: 'app-composer',
  standalone: true,
  imports: [FormsModule, DatePipe, RouterLink, ReasonPickerComponent],
  template: `
    <div class="composer">
      @if (channel() === 'email' && ws().channels.email.needsConnection) {
        <div class="alert alert-info">{{ ws().channels.email.setup }} <a routerLink="/app/settings/account" fragment="email-sending" (click)="closed.emit()">Connect my Gmail →</a>
          <br /><span class="form-hint">Until then you can open it in your own email app and confirm it was sent.</span></div>
      }
      @if (channel() === 'email' && ws().channels.email.testRedirect) {
        <div class="alert alert-info">Test mode: emails go to {{ ws().channels.email.testRedirect }}, not to the lead.</div>
      }
      @if (intro() && !compact()) {
        @if (ws().outreach.previousEmails.length) {
          <div class="alert alert-warning prev"><strong>This business was already emailed</strong>
            @for (p of ws().outreach.previousEmails; track $index) { <span>{{ p.at | date: 'MMM d, y' }} · {{ p.user?.name || 'Someone' }} · “{{ p.subject || '(no subject)' }}”</span> }
          </div>
        }
        @if (drafting()) { <p class="form-hint"><span class="spinner spinner-sm"></span> Writing a draft from the facts on file…</p> }
        @if (draftInfo()) { <p class="form-hint">{{ draftInfo() }}</p> }
        @for (w of warnings(); track w) { <div class="alert alert-warning">{{ w }}</div> }
        @if (reasons()?.options?.length) {
          <details class="reason">
            <summary>Reason: <strong>{{ reasonLabel() || 'none picked' }}</strong> · change</summary>
            <app-reason-picker [reasons]="reasons()" [busy]="drafting()" (picked)="generateDraft({ reason: $event })" />
          </details>
        }
        @if (origin() === 'ai') {
          <div class="ai-bar">
            <span><span class="ai-badge">✨ Written by AI</span> <span class="form-hint">from what we found — read it before sending</span></span>
            <span class="ai-actions">
              <button type="button" class="link-btn" (click)="generateDraft({ adjust: 'shorter', regenerate: true })" [disabled]="drafting()">Shorter</button>
              <button type="button" class="link-btn" (click)="generateDraft({ adjust: 'friendlier', regenerate: true })" [disabled]="drafting()">Friendlier</button>
              <button type="button" class="link-btn" (click)="generateDraft({ adjust: 'more_direct', regenerate: true })" [disabled]="drafting()">More direct</button>
              <button type="button" class="link-btn" (click)="generateDraft({ regenerate: true })" [disabled]="drafting()">New version</button>
              <button type="button" class="link-btn" (click)="generateDraft({ template: true })" [disabled]="drafting()">Standard template</button>
            </span>
          </div>
        }
      }
      @if (compact()) {
        @if (recipients().length > 1) {
          <div class="form-group"><label class="form-label" for="cm-to-c">To</label>
            <select id="cm-to-c" class="form-select" [(ngModel)]="recipient">@for (r of recipients(); track r.value) { <option [value]="r.value">{{ r.label }}</option> }</select></div>
        } @else if (recipient) { <p class="to-line">To <strong>{{ recipient }}</strong></p> }
      } @else {
      <div class="row2">
        <div class="form-group">
          <label class="form-label" for="cm-template">Template</label>
          <select id="cm-template" class="form-select" [ngModel]="templateId" (ngModelChange)="applyTemplate($event)">
            <option value="">Write my own</option>
            @for (group of groupedTemplates(); track group.category) {
              <optgroup [label]="group.label">
                @for (t of group.items; track t.id) { <option [value]="t.id">{{ t.name }}{{ t.scope === 'personal' ? ' (mine)' : '' }}</option> }
              </optgroup>
            }
          </select>
        </div>
        <div class="form-group">
          <label class="form-label" for="cm-to">To</label>
          <select id="cm-to" class="form-select" [(ngModel)]="recipient" (ngModelChange)="saveDraft()">
            @for (r of recipients(); track r.value) { <option [value]="r.value">{{ r.label }}</option> }
          </select>
        </div>
      </div>
      }
      @if (!recipients().length && waitingFor()) {
        <p class="to-line">To <strong>{{ waitingFor() }}</strong>, once you’ve confirmed it above</p>
      } @else if (!recipients().length) {
        <div class="alert alert-warning">There’s no {{ channel() === 'email' ? 'email address' : 'phone number' }} for this lead yet. Add one in Details first.</div>
      }

      @if (channel() === 'email') {
        <div class="form-group">
          <label class="form-label" for="cm-subject">Subject</label>
          <input id="cm-subject" class="form-control" [(ngModel)]="subject" (ngModelChange)="saveDraft()" maxlength="300" />
        </div>
      }
      <div class="form-group">
        <label class="form-label" for="cm-body">Message</label>
        <textarea #bodyEl id="cm-body" class="form-control" [rows]="channel() === 'email' ? 10 : 5" [(ngModel)]="body" (ngModelChange)="saveDraft()"></textarea>
        <div class="under">
          @if (channel() === 'sms') { <span class="form-hint">{{ body.length }} / 1600 characters</span> } @else { <span></span> }
          <span class="inserts" [hidden]="compact()">
            @if (kitItems().length) {
              <select class="form-select kit" aria-label="Insert from the Sales kit" [(ngModel)]="kitChoice" (ngModelChange)="insertKit($event)">
                <option value="">Insert from Sales kit…</option>
                @for (item of kitItems(); track item.key) { <option [value]="item.key">{{ item.label }}</option> }
              </select>
            }
            @if (openLink()) { <button type="button" class="btn btn-ghost btn-sm" (click)="insertLink()">Insert payment link</button> }
            @if (ws().briefing.emailOpener && !body.includes(ws().briefing.emailOpener!)) { <button type="button" class="btn btn-ghost btn-sm" (click)="insertReason()" title="Inserts the first line built from what the qualifier recorded">Insert why we’re reaching out</button> }
          </span>
        </div>
      </div>

      @if (unresolved().length) {
        <div class="alert alert-warning">
          Fill in {{ unresolved().join(', ') }} before sending — Leadzaro only fills in facts it actually has.
        </div>
      }

      @if (intro() && evidence().length && !compact()) {
        <details class="evidence" open>
          <summary>What this draft is based on</summary>
          <dl>
            @for (e of evidence(); track e.label) { <dt>{{ e.label }}</dt><dd>{{ e.value }}@if (e.source) { <span class="src"> — {{ e.source }}</span> }</dd> }
          </dl>
          <p class="form-hint">Edit anything that isn’t right, and don’t add claims you haven’t checked.</p>
        </details>
      }

      @if (intro() && otherChannels().length && !compact()) {
        <details class="evidence">
          <summary>Also written for {{ otherChannelsLabel() }}</summary>
          @for (c of otherChannels(); track c.key) {
            <div class="other"><div class="other-head"><strong>{{ c.label }}</strong><button type="button" class="btn btn-ghost btn-sm" (click)="copy(c.key, c.text)">{{ copied() === c.key ? 'Copied' : 'Copy' }}</button></div>
              <p class="other-text">{{ c.text }}</p></div>
          }
          <p class="form-hint">Paste it into their page or form yourself, then record it with the outcome buttons. Leadzaro never sends these for you.</p>
        </details>
      }

      <details class="next" [hidden]="compact()">
        <summary>@if (followUp()) { Schedule the follow-up ({{ nextLabel() }}) } @else { Follow-up: {{ nextAt ? nextLabel() : 'kept as already set' }} }</summary>
        <div class="row2">
          <input class="form-control" type="datetime-local" [(ngModel)]="nextAt" aria-label="Follow-up date" />
          <input class="form-control" [(ngModel)]="nextNote" placeholder="What to do next (optional)" aria-label="Follow-up note" />
        </div>
      </details>

      @if (owner()) {
        <div class="alert alert-warning owner" role="alert">
          <span><strong>{{ owner()!.name }}</strong> owns this lead. Check with them so you don’t both contact the same business.</span>
          <button type="button" class="btn btn-outline btn-sm" (click)="confirmOwner = true; ownerRetry()">{{ connected() && canSend() ? 'Send anyway' : 'Record anyway' }}</button>
        </div>
      }
      @if (repeat(); as rp) {
        <div class="alert alert-warning owner" role="alert">
          <span>{{ rp.message }}
            @for (p of rp.previous; track $index) { <br />{{ p.at | date: 'MMM d, y' }} · {{ p.user?.name || 'Someone' }} · “{{ p.subject || '(no subject)' }}” }</span>
          <button type="button" class="btn btn-outline btn-sm" (click)="confirmRecent = true; send()">Send anyway</button>
        </div>
      }
      @if (error()) { <div class="alert alert-error">{{ error() }}</div> }
      @if (sentNotice()) { <div class="alert alert-success" role="status">{{ sentNotice() }}</div> }

      <div class="actions">
        <span class="how">
          @if (connected()) { Sends from Leadzaro {{ channel() === 'email' ? 'as ' + (ws().channels.email.from || 'your sales address') + ', replies to you' : 'from ' + (ws().channels.sms.from || 'the business number') }} }
          @else { {{ channel() === 'email' ? 'Email' : 'Texting' }} isn’t connected in Leadzaro — open it in your own app, then confirm. }
        </span>
        @if (!compact()) { <button type="button" class="btn btn-ghost" (click)="closed.emit()">Close</button> }
        @if (intro() && !compact()) {
          <button type="button" class="btn btn-ghost" (click)="generateDraft()" [disabled]="drafting()" title="Replaces the text with a fresh draft from the facts on file">Start over</button>
          <button type="button" class="btn btn-outline" (click)="saveServerDraft()" [disabled]="savingDraft() || !body.trim()">{{ savingDraft() ? 'Saving…' : 'Save draft' }}</button>
        }
        @if (connected() && canSend()) {
          <button type="button" class="btn btn-primary" (click)="send()" [disabled]="sending() || !ready()">{{ sending() ? 'Sending…' : 'Send' }}</button>
        } @else {
          <a class="btn btn-outline" [class.disabled]="!ready()" [attr.href]="ready() ? externalHref() : null" (click)="openedExternally.set(true)" target="_blank" rel="noopener">Open in my {{ channel() === 'email' ? 'email app' : 'messages' }}</a>
          <button type="button" class="btn btn-primary" (click)="confirmExternal()" [disabled]="!openedExternally() || sending()">I sent it</button>
        }
      </div>
    </div>
  `,
  styles: [`
    .composer { display: flex; flex-direction: column; gap: 12px; }
    .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; @media (max-width: 560px) { grid-template-columns: 1fr; } }
    .under { display: flex; justify-content: space-between; align-items: center; margin-top: 4px; }
    .next summary { cursor: pointer; font-size: .8125rem; color: var(--text-secondary); margin-bottom: 8px; }
    .actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
    .how { flex: 1; min-width: 200px; font-size: .75rem; color: var(--text-muted); }
    a.disabled { opacity: .5; pointer-events: none; }
    .inserts { display: inline-flex; gap: 6px; align-items: center; }
    .kit { width: auto; max-width: 260px; padding-top: 5px; padding-bottom: 5px; font-size: .8rem; }
    .prev { display: flex; flex-direction: column; gap: 2px; font-size: .8rem; }
    .evidence { font-size: .8rem; summary { cursor: pointer; color: var(--text-secondary); }
      dl { display: grid; grid-template-columns: 140px 1fr; gap: 4px 10px; margin: 8px 0 4px; } dt { color: var(--text-muted); } dd { margin: 0; overflow-wrap: anywhere; } .src { color: var(--text-muted); } }
    .owner { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
    .ai-badge { background: var(--primary-50); color: var(--primary-dark); font-weight: 600; font-size: .8rem; border-radius: 999px; padding: 3px 10px; }
    .reason { margin-bottom: 10px; font-size: .88rem; summary { cursor: pointer; color: var(--text-secondary); margin-bottom: 8px; } }
    .ai-bar { padding: 8px 10px; border-radius: 10px; background: var(--bg); display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; align-items: center; }
    .ai-actions { display: inline-flex; gap: 10px; flex-wrap: wrap; }
    .link-btn { border: none; background: none; padding: 0; cursor: pointer; font: inherit; font-size: .75rem; color: var(--primary-dark); &:hover { text-decoration: underline; } &:disabled { opacity: .5; } }
    .other { border-top: 1px solid var(--border); padding-top: 6px; margin-top: 6px; }
    .other-head { display: flex; justify-content: space-between; align-items: center; }
    .other-text { white-space: pre-wrap; margin: 4px 0 0; }
    .to-line { margin: 0; font-size: .85rem; color: var(--text-secondary); }
  `],
})
export class ComposerComponent implements OnInit {
  private readonly sales = inject(SalesService);
  private readonly settings = inject(SettingsService);

  readonly ws = input.required<Workspace>();
  readonly channel = input<'email' | 'sms'>('email');
  readonly category = input<string | null>(null);
  /** Introduction mode (ADR 0014): drafted from facts on file, with the evidence shown. */
  readonly intro = input(false);
  /** V2 session: just the message and the send button; the page around it shows the AI controls and evidence. */
  readonly compact = input(false);
  /** A message prepared elsewhere (e.g. the pricing step) to review and send. */
  readonly preset = input<{ subject: string; body: string } | null>(null);
  /** A line to start the message with, e.g. why we're reaching out (ADR 0017) — inserted after the greeting, still editable. */
  readonly insert = input<string | null>(null);
  /** A paragraph added later by the screen (e.g. a free review link), placed before the sign-off; edits are kept. */
  readonly addLine = input<string | null>(null);
  private readonly addLineEffect = effect(() => {
    const text = this.addLine();
    if (!text) return;
    untracked(() => { this.body = beforeSignoff(this.body, text); this.saveDraft(); });
  });
  /** Off when the outcome that opened this email already set what happens next (ADR 0017). */
  readonly followUp = input(true);
  /** A courtesy note (thank-you): sending it doesn't move a parked lead back into active outreach. */
  readonly courtesy = input(false);
  /** V2 Phase 4: answering a reply — sent to their address, in the same Gmail thread. */
  readonly replyTo = input<{ activityId: string; to: string | null } | null>(null);
  /** An address research found that nobody has confirmed yet (Reach out asks above the message). */
  readonly waitingFor = input<string | null>(null);
  readonly sent = output<Workspace | null>();
  readonly closed = output<void>();
  /** V2: the per-channel versions of a fresh intro draft (Facebook, Instagram, contact form). */
  readonly drafted = output<IntroDraft['channels']>();

  readonly templates = signal<MessageTemplate[]>([]);
  readonly sending = signal(false);
  readonly error = signal('');
  readonly sentNotice = signal('');
  readonly openedExternally = signal(false);
  readonly owner = signal<UserRef | null>(null);
  private readonly bodyEl = viewChild<ElementRef<HTMLTextAreaElement>>('bodyEl');
  confirmOwner = false;
  confirmRecent = false;
  readonly drafting = signal(false);
  readonly savingDraft = signal(false);
  readonly draftInfo = signal('');
  readonly evidence = signal<IntroDraft['evidence']>([]);
  readonly warnings = signal<string[]>([]);
  /** V2: who wrote the draft, and its versions for the other channels. */
  readonly origin = signal<'ai' | 'template' | null>(null);
  /** The reasons on offer and the one the draft is built around (ADR 0022). */
  readonly reasons = signal<LeadReasons | null>(null);
  readonly reasonLabel = computed(() => { const r = this.reasons(); return r?.options.find((o) => o.key === r.selected)?.label ?? null; });
  readonly channelDrafts = signal<IntroDraft['channels']>(null);
  readonly copied = signal('');
  readonly otherChannels = computed(() => {
    const c = this.channelDrafts();
    if (!c) return [] as { key: string; label: string; text: string }[];
    return [
      { key: 'facebook', label: 'Facebook message', text: c.facebook },
      { key: 'instagram', label: 'Instagram message', text: c.instagram },
      { key: 'contact_form', label: 'Contact form', text: c.contact_form },
    ].filter((x) => x.text);
  });
  readonly otherChannelsLabel = computed(() => this.otherChannels().map((c) => c.label.replace(' message', '')).join(', '));
  readonly repeat = signal<{ message: string; previous: PreviousEmail[] } | null>(null);
  kitChoice = '';
  private lastAction: 'send' | 'external' = 'send';
  private readonly bodySignal = signal('');
  private readonly subjectSignal = signal('');
  private key = actionKey();

  templateId = '';
  recipient = '';
  nextAt = toLocalInput(suggestDate(this.settings.mine()?.effective.defaultFollowUpDays ?? 2));
  nextNote = '';

  get body(): string { return this.bodySignal(); }
  set body(value: string) { this.bodySignal.set(value); }
  get subject(): string { return this.subjectSignal(); }
  set subject(value: string) { this.subjectSignal.set(value); }

  readonly connected = computed(() => (this.channel() === 'email' ? this.ws().channels.email.connected : this.ws().channels.sms.connected));
  readonly canSend = computed(() => this.ws().permissions.send);
  readonly unresolved = computed(() => {
    const found = new Set<string>();
    for (const text of [this.subjectSignal(), this.bodySignal()]) for (const m of text.matchAll(PLACEHOLDER)) found.add(`{{${m[1]}}}`);
    return [...found];
  });
  readonly ready = computed(() => Boolean(this.bodySignal().trim()) && !this.unresolved().length && (this.channel() === 'sms' || Boolean(this.subjectSignal().trim())) && Boolean(this.recipients().length));
  readonly openLink = computed(() => this.ws().paymentRequests.find((r) => r.isOpen && r.url) ?? null);
  readonly recipients = computed(() => {
    const ws = this.ws();
    const list: { value: string; label: string; contactId: string | null }[] = [];
    const field = this.channel() === 'email' ? 'email' : 'phone';
    for (const c of ws.contacts) {
      const value = c[field];
      if (value && !c.doNotContact) list.push({ value, label: `${c.name} — ${value}`, contactId: c.id });
    }
    const businessValue = ws.business[field];
    if (businessValue && !list.some((r) => r.value === businessValue)) list.push({ value: businessValue, label: `${ws.business.name} — ${businessValue}`, contactId: null });
    const replyAddress = this.channel() === 'email' ? this.replyTo()?.to : null;
    if (replyAddress && !list.some((r) => r.value.toLowerCase() === replyAddress.toLowerCase())) list.unshift({ value: replyAddress, label: `${replyAddress} (who replied)`, contactId: null });
    return list;
  });
  readonly groupedTemplates = computed(() => {
    const groups = new Map<string, MessageTemplate[]>();
    for (const t of this.templates()) {
      if (!groups.has(t.category)) groups.set(t.category, []);
      groups.get(t.category)!.push(t);
    }
    return [...groups.entries()].map(([category, items]) => ({ category, label: TEMPLATE_CATEGORIES[category] ?? category, items }));
  });

  /** The approved pitch, services and prices, portfolio and objection answers (Settings → Sales kit & goals). */
  readonly kitItems = computed(() => {
    const kit = this.ws().salesKit;
    const items: { key: string; label: string; text: string }[] = [];
    if (kit?.pitch) items.push({ key: 'pitch', label: 'Our pitch', text: kit.pitch });
    if (kit?.services?.length) {
      items.push({ key: 'services', label: 'All services & prices', text: kit.services.map((sv) => `• ${sv.name}${price(sv.priceCents, sv.billing)}`).join('\n') });
      kit.services.forEach((sv, i) => items.push({ key: `svc-${i}`, label: `Service: ${sv.name}`, text: `${sv.name}${price(sv.priceCents, sv.billing)}${sv.description ? `\n${sv.description}` : ''}` }));
    }
    (kit?.portfolio || []).forEach((pf, i) => items.push({ key: `pf-${i}`, label: `Portfolio: ${pf.label}`, text: `${pf.label}: ${pf.url}` }));
    (kit?.objections || []).forEach((ob, i) => items.push({ key: `ob-${i}`, label: `Answer: ${ob.objection}`, text: ob.response }));
    return items;
  });

  /** The address was just confirmed or set aside (Reach out): follow it, without touching the message. */
  private readonly recipientEffect = effect(() => {
    const list = this.recipients();
    if (!list.some((r) => r.value === this.recipient)) this.recipient = list[0]?.value ?? '';
  });

  private get draftKey(): string { return `lz.draft.${this.ws().opportunity.id}.${this.channel()}`; }

  ngOnInit(): void {
    this.recipient = this.recipients()[0]?.value ?? '';
    const replyAddress = this.replyTo()?.to;
    if (replyAddress) this.recipient = this.recipients().find((r) => r.value.toLowerCase() === replyAddress.toLowerCase())?.value ?? this.recipient;
    if (!this.followUp()) this.nextAt = '';
    if (this.compact() && this.preset()) {
      // The outreach and follow-up screens already fetched the AI draft; use it as given.
      // No follow-up date is sent, so the server's follow-up sequence schedules the next step.
      this.subject = this.preset()!.subject;
      this.body = beforeSignoff(this.preset()!.body, this.addLine() ?? '');
      this.nextAt = '';
      return;
    }
    if (this.intro()) {
      this.sales.templates({ channel: 'email' }).subscribe({ next: (list) => this.templates.set(list), error: () => undefined });
      const saved = this.ws().opportunity.emailDraft;
      if (saved?.body) {
        this.subject = saved.subject;
        this.body = saved.body;
        if (saved.to && this.recipients().some((r) => r.value === saved.to)) this.recipient = saved.to;
        this.draftInfo.set(`Saved draft by ${saved.savedBy?.name || 'a teammate'} · ${new Date(saved.savedAt).toLocaleString()} — not sent.`);
        this.draftDetails();
      } else if (this.restoreDraft()) {
        this.draftInfo.set('Your unsent edits were restored. “New version” rewrites it.');
        this.draftDetails();
      } else {
        this.generateDraft();
      }
      return;
    }
    const preset = this.preset();
    if (preset) {
      this.subject = preset.subject;
      this.body = preset.body;
    }
    this.sales.templates({ channel: this.channel() }).subscribe({
      next: (list) => {
        this.templates.set(list);
        if (!preset && !this.restoreDraft()) {
          const match = this.category() ? list.find((t) => t.category === this.category()) : null;
          if (match) this.applyTemplate(match.id);
          else { this.startWithSignature(); this.applyInsert(); }
        } else this.applyInsert();
      },
      error: () => { if (!preset) this.restoreDraft(); },
    });
  }

  /** A blank email starts with the signature from Settings → Sales preferences. */
  private startWithSignature(): void {
    const signature = this.settings.mine()?.effective.signature;
    if (this.channel() === 'email' && signature && !this.body) this.body = `\n\n${signature}`;
  }

  applyTemplate(id: string): void {
    this.templateId = id;
    if (!id) return;
    const contactId = this.recipients().find((r) => r.value === this.recipient)?.contactId ?? null;
    this.sales.render(this.ws().opportunity.id, { templateId: id, contactId, paymentRequestId: this.openLink()?.id ?? null }).subscribe({
      next: (rendered) => {
        this.body = rendered.body;
        if (this.channel() === 'email') this.subject = rendered.subject ?? '';
        this.applyInsert();
        this.saveDraft();
      },
      error: (err) => this.error.set(err.error?.message || 'The template could not be loaded.'),
    });
  }

  /** Inserts a Sales kit item at the cursor (or at the end), still editable before sending. */
  insertKit(key: string): void {
    const item = this.kitItems().find((i) => i.key === key);
    if (!item) return;
    const el = this.bodyEl()?.nativeElement;
    const at = el && typeof el.selectionStart === 'number' ? el.selectionStart : this.body.length;
    const before = this.body.slice(0, at);
    const after = this.body.slice(at);
    const pad = before && !before.endsWith('\n') ? '\n' : '';
    this.body = `${before}${pad}${item.text}\n${after}`;
    this.saveDraft();
    setTimeout(() => { this.kitChoice = ''; });
  }

  /** A fresh, editable draft built only from facts on file (AI-written when AI is on). */
  generateDraft(opts: { regenerate?: boolean; adjust?: DraftAdjust; template?: boolean; reason?: ReasonPick } = {}): void {
    this.drafting.set(true);
    this.error.set('');
    const contactId = this.recipients().find((r) => r.value === this.recipient)?.contactId ?? null;
    this.sales.draftIntro(this.ws().opportunity.id, contactId, opts).subscribe({
      next: (draft) => {
        this.drafting.set(false);
        this.reasons.set(draft.reasons ?? null);
        this.subject = draft.subject;
        this.body = draft.body;
        this.evidence.set(draft.evidence);
        this.warnings.set(draft.warnings);
        this.origin.set(draft.origin ?? 'template');
        this.channelDrafts.set(draft.channels ?? null);
        this.drafted.emit(draft.channels ?? null);
        this.draftInfo.set('');
        this.saveDraft();
      },
      error: (err) => { this.drafting.set(false); this.error.set(err.error?.message || 'The draft couldn’t be prepared — write it yourself or try again.'); },
    });
  }

  /** Kept text stays as it is; the AI details (who wrote it, evidence, other channels) still load. */
  private draftDetails(): void {
    const contactId = this.recipients().find((r) => r.value === this.recipient)?.contactId ?? null;
    this.sales.draftIntro(this.ws().opportunity.id, contactId, {}).subscribe({
      next: (draft) => {
        this.reasons.set(draft.reasons ?? null);
        this.evidence.set(draft.evidence);
        this.warnings.set(draft.warnings);
        this.origin.set(draft.origin ?? 'template');
        this.channelDrafts.set(draft.channels ?? null);
        this.drafted.emit(draft.channels ?? null);
      },
      error: () => undefined,
    });
  }

  copy(key: string, text: string): void {
    navigator.clipboard?.writeText(text).then(() => { this.copied.set(key); setTimeout(() => this.copied.set(''), 2000); }, () => this.error.set('Couldn’t copy — select the text and copy it yourself.'));
  }

  /** Keeps the draft on the lead so a teammate sees it. Never sends. */
  saveServerDraft(): void {
    this.savingDraft.set(true);
    this.sales.saveEmailDraft(this.ws().opportunity.id, { subject: this.subject, body: this.body, to: this.recipient }).subscribe({
      next: (res) => {
        this.savingDraft.set(false);
        if (res.emailDraft) this.draftInfo.set(`Draft saved ${new Date(res.emailDraft.savedAt).toLocaleTimeString()} — not sent.`);
      },
      error: (err) => { this.savingDraft.set(false); this.error.set(err.error?.message || 'The draft wasn’t saved.'); },
    });
  }

  ownerRetry(): void {
    if (this.lastAction === 'send') this.send();
    else this.confirmExternal();
  }

  private ownerBlocked(err: { status?: number; error?: { code?: string; owner?: UserRef } }): boolean {
    if (err.status === 409 && err.error?.code === 'owned_by_other') {
      this.owner.set(err.error.owner || { id: '', name: 'Someone else' });
      return true;
    }
    return false;
  }

  /** "Insert why we're reaching out": the first line built from what the qualifier recorded (ADR 0017). */
  insertReason(): void {
    this.placeLine(this.ws().briefing.emailOpener);
  }

  /** A line handed in by the screen that opened this email, placed once the text is ready. */
  private applyInsert(): void {
    this.placeLine(this.insert());
  }

  /** Puts a line after the greeting (or first), once; it stays editable. */
  private placeLine(text: string | null): void {
    if (!text || this.body.includes(text)) return;
    const lines = this.body.split('\n');
    const greeting = /^(hi|hello|dear|good (morning|afternoon))\b/i.test(lines[0] || '');
    const at = greeting ? (lines[1] === '' ? 2 : 1) : 0;
    lines.splice(at, 0, text, '');
    this.body = lines.join('\n').replace(/\n{3,}/g, '\n\n');
    this.saveDraft();
  }

  insertLink(): void {
    const url = this.openLink()?.url;
    if (!url) return;
    this.body = this.body.includes('{{payment_link}}') ? this.body.replace(/\{\{\s*payment_link\s*\}\}/g, url) : `${this.body.trimEnd()}\n\n${url}`;
    this.saveDraft();
  }

  nextLabel(): string {
    return this.nextAt ? new Date(this.nextAt).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'none';
  }

  externalHref(): string {
    if (this.channel() === 'email') {
      return `mailto:${encodeURIComponent(this.recipient)}?subject=${encodeURIComponent(this.subject)}&body=${encodeURIComponent(this.body)}`;
    }
    return `sms:${this.recipient}?&body=${encodeURIComponent(this.body)}`;
  }

  send(): void {
    if (!this.ready()) return;
    this.lastAction = 'send';
    this.sending.set(true);
    this.error.set('');
    this.owner.set(null);
    this.repeat.set(null);
    const contactId = this.recipients().find((r) => r.value === this.recipient)?.contactId ?? null;
    this.sales.sendMessage(this.ws().opportunity.id, {
      channel: this.channel(),
      to: this.recipient,
      contactId,
      subject: this.subject,
      body: this.body,
      templateId: this.templateId || null,
      paymentRequestId: this.body.includes(this.openLink()?.url ?? '\u0000') ? this.openLink()?.id : null,
      idempotencyKey: this.key,
      confirmOwner: this.confirmOwner,
      confirmRecent: this.confirmRecent,
      intent: this.intro() ? 'intro' : (this.courtesy() ? 'courtesy' : null),
      replyToActivityId: this.replyTo()?.activityId ?? null,
      nextAction: this.nextAt ? { at: new Date(this.nextAt).toISOString(), type: 'follow_up', note: this.nextNote || null } : null,
    }).subscribe({
      next: () => {
        this.sending.set(false);
        this.key = actionKey();
        this.clearDraft();
        this.sentNotice.set('Sent.');
        this.sent.emit(null);
      },
      error: (err) => {
        this.sending.set(false);
        if (this.ownerBlocked(err)) return;
        if (err.status === 409 && ['previous_outreach', 'duplicate_send'].includes(err.error?.code)) {
          this.repeat.set({ message: err.error.message, previous: err.error.previous || [] });
          return;
        }
        // A retry of the same message after a failure is a new attempt.
        this.key = actionKey();
        this.error.set(err.error?.message || 'Not sent. Your message is saved here — try again.');
      },
    });
  }

  /** Records a message sent from the salesperson's own app (not performed by Leadzaro). */
  confirmExternal(): void {
    this.lastAction = 'external';
    this.owner.set(null);
    this.sending.set(true);
    this.sales.logOutcome(this.ws().opportunity.id, {
      channel: this.channel(),
      outcome: 'sent',
      origin: 'external',
      contactId: this.recipients().find((r) => r.value === this.recipient)?.contactId ?? null,
      note: this.channel() === 'email' ? `${this.subject}\n\n${this.body}` : this.body,
      nextAction: this.nextAt ? { at: new Date(this.nextAt).toISOString(), type: 'follow_up', note: this.nextNote || null } : null,
      idempotencyKey: this.key,
      confirmOwner: this.confirmOwner,
    }).subscribe({
      next: (workspace) => {
        this.sending.set(false);
        this.key = actionKey();
        this.clearDraft();
        const link = this.openLink();
        if (link?.url && this.body.includes(link.url) && link.status === 'created') {
          this.sales.markSent(link.id, this.channel()).subscribe({ next: () => this.sent.emit(null), error: () => this.sent.emit(workspace) });
        } else this.sent.emit(workspace);
      },
      error: (err) => { this.sending.set(false); if (!this.ownerBlocked(err)) this.error.set(err.error?.message || 'Not saved — try again.'); },
    });
  }

  saveDraft(): void {
    try {
      localStorage.setItem(this.draftKey, JSON.stringify({ subject: this.subject, body: this.body, recipient: this.recipient, templateId: this.templateId }));
    } catch { /* storage unavailable */ }
  }

  private restoreDraft(): boolean {
    try {
      const raw = localStorage.getItem(this.draftKey);
      if (!raw) return false;
      const draft = JSON.parse(raw);
      if (!draft.body) return false;
      this.subject = draft.subject ?? '';
      this.body = draft.body;
      this.templateId = draft.templateId ?? '';
      if (draft.recipient && this.recipients().some((r) => r.value === draft.recipient)) this.recipient = draft.recipient;
      return true;
    } catch {
      return false;
    }
  }

  private clearDraft(): void {
    try { localStorage.removeItem(this.draftKey); } catch { /* ignore */ }
  }
}
