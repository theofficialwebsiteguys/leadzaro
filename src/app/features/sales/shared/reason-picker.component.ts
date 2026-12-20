import { Component, computed, effect, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { LeadReasons, ReasonPick } from '../../../core/models/sales.model';

/**
 * The reason a message is built around (ADR 0022): what research found, other
 * angles that suit the type of business, or the person's own words. Picking
 * one rewrites the message; nothing else about the business is brought up.
 */
@Component({
  selector: 'app-reason-picker',
  standalone: true,
  imports: [FormsModule],
  template: `
    @if (reasons(); as r) {
      <div class="rp" role="group" aria-label="Reason for reaching out">
        @if (found().length) {
          <p class="rp-group">Found in research</p>
          @for (o of found(); track o.key) {
            <button type="button" class="rp-item" [class.on]="r.selected === o.key" [attr.aria-pressed]="r.selected === o.key" [disabled]="busy()" (click)="choose(o.key)">
              <span class="rp-label">{{ o.label }}@if (o.unsure) { <span class="rp-unsure">check first</span> }</span>
              @if (o.detail) { <span class="rp-detail">{{ o.detail }}</span> }
            </button>
          }
        }
        @if (ideas().length) {
          <details class="rp-more" [open]="!found().length || ideaInUse()">
            <summary>{{ found().length ? 'Other angles' : 'Angles for this type of business' }} ({{ ideas().length }})</summary>
            @for (o of ideas(); track o.key) {
              <button type="button" class="rp-item" [class.on]="r.selected === o.key" [attr.aria-pressed]="r.selected === o.key" [disabled]="busy()" (click)="choose(o.key)">
                <span class="rp-label">{{ o.label }}</span>
                @if (o.detail) { <span class="rp-detail">{{ o.detail }}</span> }
              </button>
            }
          </details>
        }
        @if (writing()) {
          <div class="rp-own">
            <textarea class="form-control" rows="3" maxlength="1000" [ngModel]="text()" (ngModelChange)="text.set($event)" aria-label="Your reason for reaching out" placeholder="In your own words, e.g. “I eat there often and their menu is only a photo on Facebook.”"></textarea>
            <div class="rp-own-actions">
              <button type="button" class="btn btn-primary btn-sm" [disabled]="busy() || !text().trim()" (click)="useOwn()">Write it with this reason</button>
              <button type="button" class="btn btn-ghost btn-sm" (click)="writing.set(false)">Cancel</button>
            </div>
          </div>
        } @else if (r.ownText) {
          <div class="rp-mine">
            <button type="button" class="rp-item" [class.on]="r.selected === 'own'" [attr.aria-pressed]="r.selected === 'own'" [disabled]="busy()" (click)="choose('own')">
              <span class="rp-label">Your reason</span><span class="rp-detail">{{ r.ownText }}</span>
            </button>
            <button type="button" class="rp-link" [disabled]="busy()" (click)="startOwn()">Edit your reason</button>
          </div>
        } @else {
          <button type="button" class="rp-link" [disabled]="busy()" (click)="startOwn()">+ Write your own reason</button>
        }
      </div>
    }
  `,
  styles: [`
    .rp { display: flex; flex-direction: column; gap: 6px; }
    .rp-group, .rp-more summary { margin: 0; font-size: .78rem; color: var(--text-muted); }
    .rp-more { margin-top: 4px; summary { cursor: pointer; padding: 2px 0; } .rp-item { margin-top: 6px; } }
    .rp-item { display: flex; flex-direction: column; gap: 2px; width: 100%; text-align: left; padding: 8px 12px; border: 1px solid var(--border); border-radius: 10px; background: var(--card); font: inherit; cursor: pointer; color: var(--text-primary);
      &:hover:not(:disabled) { border-color: var(--primary-light); }
      &:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
      &:disabled { cursor: default; opacity: .65; }
      &.on { border-color: var(--primary); background: var(--primary-50); opacity: 1; } }
    .rp-label { font-size: .9rem; font-weight: 600; }
    .rp-detail { font-size: .8rem; color: var(--text-secondary); overflow-wrap: anywhere; }
    .rp-unsure { margin-left: 8px; font-size: .7rem; font-weight: 500; color: var(--warning-text); background: var(--warning-bg); border-radius: 999px; padding: 1px 8px; }
    .rp-own, .rp-mine { display: flex; flex-direction: column; gap: 6px; margin-top: 4px; }
    .rp-own-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .rp-link { align-self: flex-start; border: none; background: none; padding: 4px 0; font: inherit; font-size: .85rem; color: var(--primary-dark); cursor: pointer; &:hover { text-decoration: underline; } }
  `],
})
export class ReasonPickerComponent {
  readonly reasons = input<LeadReasons | null>(null);
  readonly busy = input(false);
  readonly picked = output<ReasonPick>();

  readonly writing = signal(false);
  readonly text = signal('');
  readonly found = computed(() => (this.reasons()?.options ?? []).filter((o) => o.source === 'found'));
  readonly ideas = computed(() => (this.reasons()?.options ?? []).filter((o) => o.source === 'idea'));
  readonly ideaInUse = computed(() => this.ideas().some((o) => o.key === this.reasons()?.selected));

  constructor() {
    // A saved own reason closes the box; until then the typed text stays, also when saving it fails.
    effect(() => {
      const r = this.reasons();
      untracked(() => { if (this.writing() && r?.selected === 'own' && r.ownText === this.text().trim()) this.writing.set(false); });
    });
  }

  choose(key: string): void {
    if (key !== this.reasons()?.selected) this.picked.emit({ key });
  }

  startOwn(): void {
    this.text.set(this.reasons()?.ownText ?? '');
    this.writing.set(true);
  }

  useOwn(): void {
    const text = this.text().trim();
    if (text) this.picked.emit({ key: 'own', text });
  }
}
