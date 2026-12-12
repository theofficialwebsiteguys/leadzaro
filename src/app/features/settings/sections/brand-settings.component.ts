import { Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { SalesService } from '../../../core/services/sales.service';
import { Brand } from '../../../core/models/sales.model';

interface BrandForm {
  name: string; website: string; description: string; voice: string; signature: string; senders: string;
  services: { name: string; price: string; billing: 'one_time' | 'monthly' | 'yearly'; description: string }[];
  examples: { channel: string; text: string }[];
}

function toForm(b: Brand | null): BrandForm {
  return {
    name: b?.name ?? '',
    website: b?.website ?? '',
    description: b?.description ?? '',
    voice: b?.voice ?? '',
    signature: b?.signature ?? '',
    senders: (b?.senders ?? []).join(', '),
    services: (b?.services ?? []).map((s) => ({ name: s.name, price: s.priceCents === null || s.priceCents === undefined ? '' : String(s.priceCents / 100), billing: s.billing, description: s.description ?? '' })),
    examples: (b?.examples ?? []).map((e) => ({ channel: e.channel, text: e.text })),
  };
}

/**
 * Brands (Leadzaro V2, ADR 0019): who outreach comes from — e.g. The
 * Official Website Guys or CannaOS. AI drafts use only the brand's own
 * services, prices, voice and signature, so what's written here is what a
 * draft may say. Administrators edit; the server enforces it.
 */
@Component({
  selector: 'app-brand-settings',
  standalone: true,
  imports: [FormsModule],
  template: `
    <section class="set-section">
      <div class="set-intro"><h2>Brands</h2><p>Who your outreach comes from. Drafts use only the selected brand’s services, prices, voice and signature.</p></div>
      @if (error()) { <div class="alert alert-error">{{ error() }}</div> }
      @if (notice()) { <div class="alert alert-success" role="status">{{ notice() }}</div> }

      <div class="brand-tabs">
        @for (b of brands(); track b.id) {
          <button type="button" class="btn btn-sm" [class.btn-primary]="selected()?.id === b.id" [class.btn-outline]="selected()?.id !== b.id" (click)="pick(b)">{{ b.name }}@if (b.isDefault) { · default }@if (b.status === 'inactive') { · off }</button>
        }
        <button type="button" class="btn btn-ghost btn-sm" (click)="startNew()">+ New brand</button>
      </div>

      @if (selected() || creating()) {
        <form class="set-card" (ngSubmit)="save()">
          <div class="set-card-body">
            <div class="row2">
              <div class="form-group"><label class="form-label" for="b-name">Name</label><input id="b-name" class="form-control" name="name" [(ngModel)]="form.name" maxlength="150" required /></div>
              <div class="form-group"><label class="form-label" for="b-web">Website</label><input id="b-web" class="form-control" name="website" [(ngModel)]="form.website" placeholder="https://…" maxlength="500" /></div>
            </div>
            <div class="form-group"><label class="form-label" for="b-desc">What this brand does</label>
              <textarea id="b-desc" class="form-control" rows="2" name="description" [(ngModel)]="form.description" maxlength="2000" placeholder="We build and look after websites for local businesses."></textarea></div>
            <div class="form-group"><label class="form-label" for="b-voice">Voice and style for drafts</label>
              <textarea id="b-voice" class="form-control" rows="3" name="voice" [(ngModel)]="form.voice" maxlength="2000" placeholder="Friendly and plain-spoken. Short sentences. No jargon. Sound like a local person, not a marketing agency."></textarea></div>
            <div class="form-group"><label class="form-label" for="b-sig">Email signature</label>
              <textarea id="b-sig" class="form-control" rows="3" name="signature" [(ngModel)]="form.signature" maxlength="1000" placeholder="Name&#10;Company&#10;Phone&#10;Business postal address"></textarea>
              <span class="form-hint">Include your business postal address: commercial email must have one. Leave empty to use each person’s own signature.</span></div>
            <div class="form-group"><label class="form-label" for="b-senders">Sender addresses</label>
              <input id="b-senders" class="form-control" name="senders" [(ngModel)]="form.senders" placeholder="sales@example.com, hello@example.com" />
              <span class="form-hint">Gmail “send as” addresses allowed for this brand, separated by commas.</span></div>

            <h3 class="sub">Services and approved prices</h3>
            <p class="form-hint">Drafts may only quote prices from this list. Leave it empty to use the Sales kit’s services.</p>
            @for (sv of form.services; track $index; let i = $index) {
              <div class="svc">
                <input class="form-control" [name]="'sn' + i" [(ngModel)]="sv.name" placeholder="Service name" maxlength="120" aria-label="Service name" />
                <input class="form-control" [name]="'sp' + i" [(ngModel)]="sv.price" placeholder="Price ($)" inputmode="decimal" aria-label="Price in dollars" />
                <select class="form-select" [name]="'sb' + i" [(ngModel)]="sv.billing" aria-label="Billed">
                  <option value="one_time">One-time</option><option value="monthly">Monthly</option><option value="yearly">Yearly</option>
                </select>
                <button type="button" class="btn btn-ghost btn-sm" (click)="form.services.splice(i, 1)" [attr.aria-label]="'Remove ' + (sv.name || 'service')">×</button>
                <input class="form-control span" [name]="'sd' + i" [(ngModel)]="sv.description" placeholder="What’s included (optional)" maxlength="500" aria-label="Description" />
              </div>
            }
            <button type="button" class="btn btn-ghost btn-sm" (click)="form.services.push({ name: '', price: '', billing: 'monthly', description: '' })">+ Add service</button>

            <h3 class="sub">Approved example messages</h3>
            <p class="form-hint">Up to 10 messages you liked. Drafts copy their style, not their facts.</p>
            @for (ex of form.examples; track $index; let i = $index) {
              <div class="ex">
                <select class="form-select" [name]="'ec' + i" [(ngModel)]="ex.channel" aria-label="Channel">
                  <option value="email">Email</option><option value="facebook">Facebook</option><option value="instagram">Instagram</option><option value="contact_form">Contact form</option>
                </select>
                <textarea class="form-control" rows="3" [name]="'et' + i" [(ngModel)]="ex.text" maxlength="3000" aria-label="Example message"></textarea>
                <button type="button" class="btn btn-ghost btn-sm" (click)="form.examples.splice(i, 1)" aria-label="Remove example">×</button>
              </div>
            }
            @if (form.examples.length < 10) { <button type="button" class="btn btn-ghost btn-sm" (click)="form.examples.push({ channel: 'email', text: '' })">+ Add example</button> }
          </div>
          <div class="set-card-foot">
            @if (selected() && !selected()!.isDefault && !creating()) {
              <button type="button" class="btn btn-ghost btn-sm" (click)="makeDefault()" [disabled]="saving()">Make default</button>
              <button type="button" class="btn btn-ghost btn-sm" (click)="toggleActive()" [disabled]="saving()">{{ selected()!.status === 'active' ? 'Turn off' : 'Turn on' }}</button>
            }
            <button type="submit" class="btn btn-primary" [disabled]="saving() || !form.name.trim()">{{ saving() ? 'Saving…' : (creating() ? 'Create brand' : 'Save') }}</button>
          </div>
        </form>
      }
    </section>
  `,
  styles: [`
    .brand-tabs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
    .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; @media (max-width: 640px) { grid-template-columns: 1fr; } }
    .sub { font-size: .9rem; margin: 18px 0 2px; }
    .svc { display: grid; grid-template-columns: 1fr 110px 130px auto; gap: 6px; margin: 8px 0; .span { grid-column: 1 / -1; } }
    .ex { display: grid; grid-template-columns: 140px 1fr auto; gap: 6px; margin: 8px 0; align-items: start; }
    .set-card-foot { display: flex; gap: 8px; justify-content: flex-end; padding: 12px 16px; }
  `],
})
export class BrandSettingsComponent implements OnInit {
  private readonly sales = inject(SalesService);

  readonly brands = signal<Brand[]>([]);
  readonly selected = signal<Brand | null>(null);
  readonly creating = signal(false);
  readonly saving = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  form: BrandForm = toForm(null);

  ngOnInit(): void {
    this.load();
  }

  private load(keepId?: string): void {
    this.sales.brands().subscribe({
      next: (res) => {
        this.brands.set(res.brands);
        const pick = res.brands.find((b) => b.id === keepId) ?? res.brands[0] ?? null;
        if (pick) this.pick(pick);
      },
      error: (err) => this.error.set(err.error?.message || 'Brands couldn’t be loaded.'),
    });
  }

  pick(b: Brand): void {
    this.creating.set(false);
    this.selected.set(b);
    this.form = toForm(b);
    this.notice.set('');
  }

  startNew(): void {
    this.creating.set(true);
    this.selected.set(null);
    this.form = toForm(null);
    this.notice.set('');
  }

  private payload(): Partial<Brand> {
    return {
      name: this.form.name.trim(),
      website: this.form.website.trim() || null,
      description: this.form.description,
      voice: this.form.voice,
      signature: this.form.signature,
      senders: this.form.senders.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean),
      services: this.form.services.filter((s) => s.name.trim()).map((s) => ({
        name: s.name.trim(),
        priceCents: s.price.trim() === '' ? null : Math.round(Number(s.price.replace(/[$,\s]/g, '')) * 100),
        billing: s.billing,
        description: s.description.trim() || null,
      })),
      examples: this.form.examples.filter((e) => e.text.trim()).map((e) => ({ channel: e.channel, category: null, text: e.text.trim() })),
    };
  }

  save(): void {
    this.saving.set(true);
    this.error.set('');
    const req = this.creating() ? this.sales.createBrand(this.payload()) : this.sales.updateBrand(this.selected()!.id, this.payload());
    req.subscribe({
      next: (res) => { this.saving.set(false); this.notice.set('Saved.'); this.load(res.brand.id); },
      error: (err) => { this.saving.set(false); this.error.set(err.error?.message || 'Not saved — try again.'); },
    });
  }

  makeDefault(): void { this.patch({ isDefault: true }); }
  toggleActive(): void { this.patch({ status: this.selected()!.status === 'active' ? 'inactive' : 'active' }); }

  private patch(body: Partial<Brand>): void {
    const id = this.selected()!.id;
    this.saving.set(true);
    this.error.set('');
    this.sales.updateBrand(id, body).subscribe({
      next: () => { this.saving.set(false); this.load(id); },
      error: (err) => { this.saving.set(false); this.error.set(err.error?.message || 'Not saved — try again.'); },
    });
  }
}
