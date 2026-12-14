import { Component, ElementRef, HostListener, Injectable, effect, inject, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { Subject, debounceTime, distinctUntilChanged, switchMap, of, catchError } from 'rxjs';
import { SalesService } from '../../core/services/sales.service';
import { OrganizationContextService } from '../../core/services/organization-context.service';
import { LeadRow } from '../../core/models/sales.model';

/** Opens the quick find from anywhere (sidebar button, Ctrl/⌘K). */
@Injectable({ providedIn: 'root' })
export class QuickFindService {
  readonly open = signal(false);
}

/**
 * Jump to any business in two seconds (e.g. when someone calls back):
 * name, city, category, phone or email. Uses the business list endpoint,
 * so the server applies the same permissions as the Businesses page.
 */
@Component({
  selector: 'app-quick-find',
  standalone: true,
  imports: [FormsModule],
  template: `
    @if (svc.open()) {
      <div class="qf-backdrop" (click)="close()"></div>
      <div class="qf" role="dialog" aria-modal="true" aria-label="Find a business">
        <input #box class="qf-input" type="search" [(ngModel)]="q" (ngModelChange)="typed$.next($event)"
               placeholder="Find a business — name, town, phone or email" aria-label="Find a business" autocomplete="off" (keydown)="onKey($event)" />
        @if (error()) { <p class="qf-note">{{ error() }}</p> }
        @else if (q.trim().length < 2) { <p class="qf-note">Type at least 2 letters. <kbd>↑</kbd> <kbd>↓</kbd> to choose, <kbd>Enter</kbd> to open, <kbd>Esc</kbd> to close.</p> }
        @else if (loading()) { <p class="qf-note">Searching…</p> }
        @else if (!results().length) { <p class="qf-note">No business matches “{{ q.trim() }}”.</p> }
        <ul class="qf-list" role="listbox">
          @for (r of results(); track r.opportunityId; let i = $index) {
            <li role="option" [attr.aria-selected]="i === active()" [class.active]="i === active()" (mouseenter)="active.set(i)" (click)="go(r)">
              <span class="qf-name">{{ r.businessName }}</span>
              <span class="qf-meta">{{ place(r) }}</span>
              <span class="qf-stage">{{ r.isClient ? 'Client' : r.stageLabel }}</span>
            </li>
          }
        </ul>
      </div>
    }
  `,
  styles: [`
    .qf-backdrop { position: fixed; inset: 0; background: rgba(17, 24, 39, .32); z-index: 1000; }
    .qf { position: fixed; top: 12vh; left: 50%; transform: translateX(-50%); width: min(600px, calc(100vw - 32px)); background: #fff; border: 1px solid var(--border, #E5E7EB); border-radius: 12px; box-shadow: 0 24px 48px rgba(16, 24, 40, .18); z-index: 1001; overflow: hidden; }
    .qf-input { width: 100%; border: 0; border-bottom: 1px solid var(--border, #E5E7EB); padding: 16px 18px; font-size: 1rem; outline: none; }
    .qf-note { margin: 0; padding: 14px 18px; color: var(--text-secondary, #6B7280); font-size: .88rem; }
    .qf-list { list-style: none; margin: 0; padding: 6px; max-height: 50vh; overflow-y: auto; }
    .qf-list li { display: grid; grid-template-columns: 1fr auto; grid-template-areas: 'name stage' 'meta stage'; gap: 0 12px; padding: 9px 12px; border-radius: 8px; cursor: pointer; }
    .qf-list li.active { background: var(--accent-soft, #EEF2FF); }
    .qf-name { grid-area: name; font-weight: 600; font-size: .93rem; }
    .qf-meta { grid-area: meta; color: var(--text-secondary, #6B7280); font-size: .8rem; }
    .qf-stage { grid-area: stage; align-self: center; font-size: .78rem; color: var(--text-secondary, #6B7280); }
  `],
})
export class QuickFindComponent {
  readonly svc = inject(QuickFindService);
  private readonly sales = inject(SalesService);
  private readonly org = inject(OrganizationContextService);
  private readonly router = inject(Router);
  private readonly box = viewChild<ElementRef<HTMLInputElement>>('box');

  q = '';
  readonly typed$ = new Subject<string>();
  readonly results = signal<LeadRow[]>([]);
  readonly active = signal(0);
  readonly loading = signal(false);
  readonly error = signal('');

  constructor() {
    // Focus the box whenever it opens.
    effect(() => { if (this.svc.open()) setTimeout(() => this.box()?.nativeElement.focus()); });
    this.typed$.pipe(
      debounceTime(200),
      distinctUntilChanged(),
      switchMap((text) => {
        const term = text.trim();
        this.error.set('');
        if (term.length < 2) { this.loading.set(false); return of(null); }
        this.loading.set(true);
        return this.sales.leads({ q: term, owner: 'all', stage: '', view: 'active', limit: 8, page: 1 }).pipe(
          catchError((e) => { this.error.set(e?.status === 403 ? 'You don’t have access to the business list.' : 'Search didn’t work — try again.'); return of(null); }),
        );
      }),
    ).subscribe((res) => {
      this.loading.set(false);
      this.results.set(res?.items ?? []);
      this.active.set(0);
    });
  }

  @HostListener('document:keydown', ['$event'])
  onGlobalKey(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      if (!this.org.hasPermission('leads.read')) return;
      event.preventDefault();
      this.svc.open.set(!this.svc.open());
    }
  }

  onKey(event: KeyboardEvent): void {
    const n = this.results().length;
    if (event.key === 'Escape') { event.preventDefault(); this.close(); }
    else if (event.key === 'ArrowDown' && n) { event.preventDefault(); this.active.set((this.active() + 1) % n); }
    else if (event.key === 'ArrowUp' && n) { event.preventDefault(); this.active.set((this.active() - 1 + n) % n); }
    else if (event.key === 'Enter' && n) { event.preventDefault(); this.go(this.results()[this.active()]); }
  }

  go(r: LeadRow): void {
    this.close();
    this.router.navigate(['/app/leads', r.opportunityId]);
  }

  close(): void {
    this.svc.open.set(false);
    this.q = '';
    this.results.set([]);
    this.error.set('');
  }

  place(r: LeadRow): string {
    return [r.category, [r.city, r.state].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
  }
}
