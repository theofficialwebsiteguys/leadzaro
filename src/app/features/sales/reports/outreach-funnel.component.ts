import { Component, OnInit, inject, signal } from '@angular/core';
import { SalesService } from '../../../core/services/sales.service';
import { FunnelReport, FunnelRow } from '../../../core/models/sales.model';

type Dimension = 'channel' | 'industry' | 'brand' | 'person';

const CHANNELS: Record<string, string> = {
  email: 'Email', facebook: 'Facebook', instagram: 'Instagram', contact_form: 'Contact form', call: 'Call', sms: 'Text', in_person: 'Visit', linkedin: 'LinkedIn', message: 'Message', other: 'Other',
};

/**
 * The outreach funnel (V2 Phase 5): businesses first contacted in the period
 * and how many replied, showed interest and became clients — by channel,
 * industry, brand or person — with paid-service costs per reply and client.
 */
@Component({
  selector: 'app-outreach-funnel',
  standalone: true,
  template: `
    <section class="card funnel">
      <header>
        <div><h2>Outreach funnel</h2><p class="form-hint">Unique businesses first contacted in the period. Test leads are left out.</p></div>
        <div class="seg" role="group" aria-label="Period">
          @for (d of periods; track d) { <button type="button" [class.active]="days() === d" (click)="load(d)">{{ d === 365 ? '1 year' : d + ' days' }}</button> }
        </div>
      </header>
      @if (error()) { <div class="alert alert-error">{{ error() }}</div> }
      @if (data(); as f) {
        <div class="steps">
          <div><strong>{{ f.total.contacted }}</strong><span>contacted</span><small>{{ f.messagesSent }} messages</small></div>
          <div><strong>{{ f.total.replied }}</strong><span>replied</span><small>{{ pct(f.total.replyRate) }}</small></div>
          <div><strong>{{ f.total.interested }}</strong><span>interested</span><small>{{ pct(f.total.interestRate) }}</small></div>
          <div><strong>{{ f.total.won }}</strong><span>became clients</span><small>{{ pct(f.total.winRate) }}</small></div>
          <div class="cost"><strong>{{ money(f.costs.totalCents) }}</strong><span>AI &amp; search spend</span>
            <small>{{ money(f.costs.perReplyCents) }} per reply · {{ money(f.costs.perClientCents) }} per client</small></div>
        </div>
        <div class="seg by" role="group" aria-label="Break down by">
          @for (d of dims; track d.key) { <button type="button" [class.active]="dim() === d.key" (click)="dim.set(d.key)">By {{ d.label }}</button> }
        </div>
        <table class="table">
          <thead><tr><th>{{ dimLabel() }}</th><th>Contacted</th><th>Replied</th><th>Interested</th><th>Clients</th></tr></thead>
          <tbody>
            @for (r of rows(f); track r.key) {
              <tr><td>{{ label(r.key) }}</td><td>{{ r.contacted }}</td><td>{{ r.replied }} <small>{{ pct(r.replyRate) }}</small></td><td>{{ r.interested }} <small>{{ pct(r.interestRate) }}</small></td><td>{{ r.won }}</td></tr>
            } @empty { <tr><td colspan="5" class="muted">Nobody was contacted in this period.</td></tr> }
          </tbody>
        </table>
      } @else if (!error()) { <div class="loading-state"><div class="spinner"></div></div> }
    </section>
  `,
  styles: [`
    .funnel { padding: 18px; display: flex; flex-direction: column; gap: 14px; margin-bottom: 18px; }
    header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; h2 { margin: 0; font-size: 1.05rem; } p { margin: 2px 0 0; } }
    .steps { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; @media (max-width: 800px) { grid-template-columns: repeat(2, 1fr); }
      div { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; }
      strong { font-size: 1.35rem; } span { font-size: .8rem; color: var(--text-secondary); } small { font-size: .72rem; color: var(--text-muted); } }
    .seg { display: inline-flex; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; align-self: flex-start;
      button { border: none; background: none; padding: 5px 10px; font: inherit; font-size: .8rem; cursor: pointer; color: var(--text-secondary); }
      button.active { background: var(--primary); color: #fff; } }
    table small { color: var(--text-muted); }
    .muted { color: var(--text-muted); }
  `],
})
export class OutreachFunnelComponent implements OnInit {
  private readonly sales = inject(SalesService);
  readonly periods = [7, 30, 90, 365];
  readonly dims: { key: Dimension; label: string }[] = [
    { key: 'channel', label: 'channel' }, { key: 'industry', label: 'industry' }, { key: 'brand', label: 'brand' }, { key: 'person', label: 'person' },
  ];
  readonly days = signal(30);
  readonly dim = signal<Dimension>('channel');
  readonly data = signal<FunnelReport | null>(null);
  readonly error = signal('');

  ngOnInit(): void { this.load(30); }

  load(days: number): void {
    this.days.set(days);
    this.data.set(null);
    this.error.set('');
    this.sales.funnel(days).subscribe({ next: (f) => this.data.set(f), error: (err) => this.error.set(err.error?.message || 'The funnel could not be loaded.') });
  }

  rows(f: FunnelReport): FunnelRow[] { return f[this.dim()]; }
  dimLabel(): string { return { channel: 'First channel', industry: 'Industry', brand: 'Brand', person: 'Reached out by' }[this.dim()]; }
  label(key: string): string { return this.dim() === 'channel' ? CHANNELS[key] ?? key : key; }
  pct(v: number | null): string { return v === null ? '' : `${v}%`; }
  money(cents: number | null): string { return cents === null ? '—' : `$${(cents / 100).toFixed(cents < 100 ? 3 : 2)}`; }
}
