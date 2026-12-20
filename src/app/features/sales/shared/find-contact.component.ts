import { Component, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { SalesService } from '../../../core/services/sales.service';
import { ContactPoint, facebookSearchUrl, findPageUrl } from '../../../core/models/sales.model';

/**
 * Finding a business's page by hand when research came up empty (ADR 0023):
 * one button opens a Google search for it in a new tab, and whatever is
 * copied back (a page link, an email, a whole About section) is read and
 * saved. The search is the person's own, in their own browser.
 */
@Component({
  selector: 'app-find-contact',
  standalone: true,
  imports: [FormsModule],
  template: `
    <div class="find">
      <div class="steps">
        <a class="btn btn-outline btn-sm" [href]="pageUrl()" target="_blank" rel="noopener">Find their page ↗</a>
        <span class="muted">Opens a Google search. Copy their page link or email, then paste it here. (<a [href]="facebookUrl()" target="_blank" rel="noopener">Search Facebook instead</a>)</span>
      </div>
      <textarea class="form-control" rows="3" [(ngModel)]="text" [attr.aria-label]="'Contact details for ' + name()" placeholder="e.g. facebook.com/theirpage or hello@theirshop.com"></textarea>
      <div class="row">
        <button type="button" class="btn btn-primary btn-sm" [disabled]="!text.trim() || busy()" (click)="save()">
          @if (busy()) { <span class="spinner spinner-sm"></span> } {{ saveLabel() }}
        </button>
        <ng-content />
        @if (message() || note()) { <span class="note" role="status">{{ message() || note() }}</span> }
      </div>
    </div>
  `,
  styles: [`
    .find { max-width: 640px; display: grid; gap: 8px; }
    .steps, .row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .steps .muted { flex: 1; min-width: 220px; }
    .muted { color: var(--text-muted); font-size: .82rem; }
    .note { color: var(--text-secondary); font-size: .875rem; }
  `],
})
export class FindContactComponent {
  private readonly sales = inject(SalesService);

  readonly opportunityId = input.required<string>();
  readonly name = input.required<string>();
  readonly city = input<string | null | undefined>(null);
  readonly state = input<string | null | undefined>(null);
  readonly saveLabel = input('Save');
  /** Something the parent wants to say next to the buttons. */
  readonly note = input('');
  readonly saved = output<ContactPoint[]>();

  readonly busy = signal(false);
  readonly message = signal('');
  text = '';

  pageUrl(): string { return findPageUrl(this.name(), this.city(), this.state()); }
  facebookUrl(): string { return facebookSearchUrl(this.name(), this.city()); }

  save(): void {
    if (this.busy() || !this.text.trim()) return;
    this.busy.set(true);
    this.message.set('');
    this.sales.pasteContactPoints(this.opportunityId(), { text: this.text, save: true }).subscribe({
      next: (res) => { this.busy.set(false); this.text = ''; this.saved.emit(res.contactPoints ?? []); },
      error: (e) => {
        this.busy.set(false);
        this.message.set(e.error?.message === 'Nothing to save.' ? 'Nothing in that looks like an email, a page address or a phone number.' : e.error?.message || 'Couldn’t save that. Try again.');
      },
    });
  }
}
