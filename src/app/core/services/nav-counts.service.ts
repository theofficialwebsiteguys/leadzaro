import { Injectable, effect, inject, signal, untracked } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { filter } from 'rxjs';
import { SalesService } from './sales.service';
import { OrganizationContextService } from './organization-context.service';

export interface WorkCounts {
  /** Businesses ready for an outreach session. */
  ready: number | null;
  readyCapped: boolean;
  /** Conversations where they replied and we haven't. */
  replies: number | null;
  /** Follow-ups overdue or due today, plus payment links to chase. */
  followUps: number | null;
}

const FOLLOW_UP_REASONS = ['overdue', 'due_today', 'payment'];
const MIN_GAP_MS = 20_000;

/**
 * The live counts behind the sidebar and Today (ADR 0020): how much work
 * waits at each outreach step. Read from the same endpoints the pages use,
 * so the server's permission checks apply; a count someone can't see stays
 * null and its badge is hidden.
 */
@Injectable({ providedIn: 'root' })
export class NavCountsService {
  private readonly sales = inject(SalesService);
  private readonly org = inject(OrganizationContextService);
  private last = 0;
  private started = false;

  readonly counts = signal<WorkCounts>({ ready: null, readyCapped: false, replies: null, followUps: null });

  constructor() {
    // The workspace (and its permissions) can load after the menu: count once it's known.
    effect(() => {
      if (this.org.membership() && this.started) untracked(() => this.refresh(true));
    });
  }

  /** Starts refreshing on navigation and every two minutes while the tab is visible. */
  start(router: Router): void {
    if (this.started) return;
    this.started = true;
    router.events.pipe(filter((e) => e instanceof NavigationEnd)).subscribe(() => this.refresh());
    setInterval(() => { if (document.visibilityState === 'visible') this.refresh(true); }, 120_000);
    this.refresh(true);
  }

  refresh(force = false): void {
    if (!this.org.membership() || this.org.membership()?.membershipType !== 'employee') return;
    const now = Date.now();
    if (!force && now - this.last < MIN_GAP_MS) return;
    this.last = now;
    if (this.org.hasPermission('outreach.create')) {
      this.sales.sessionStatus().subscribe({ next: (s) => this.patch({ ready: s.ready, readyCapped: s.capped }), error: () => undefined });
    }
    if (this.org.hasPermission('outreach.read')) {
      this.sales.conversations({ filter: 'needs_reply', scope: 'mine', limit: 1 }).subscribe({ next: (r) => this.patch({ replies: r.counts.needs_reply ?? 0 }), error: () => undefined });
      this.sales.queue({ reasons: FOLLOW_UP_REASONS }).subscribe({
        next: (r) => this.patch({ followUps: r.items.filter((i) => FOLLOW_UP_REASONS.includes(i.reason)).length }),
        error: () => undefined,
      });
    }
  }

  private patch(p: Partial<WorkCounts>): void {
    this.counts.update((c) => ({ ...c, ...p }));
  }
}
