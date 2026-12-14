import { Component, OnDestroy, OnInit, computed, inject, output, signal } from '@angular/core';
import { QuickFindService } from '../quick-find/quick-find.component';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterLinkActive } from '@angular/router';
import { filter, map, startWith } from 'rxjs';
import { WorkModeService } from '../../core/services/work-mode.service';
import { WorkRole } from '../../core/models/workflow.model';
import { AuthService } from '../../core/services/auth.service';
import { OrganizationContextService } from '../../core/services/organization-context.service';
import { NotificationService } from '../../core/services/notification.service';
import { NavCountsService } from '../../core/services/nav-counts.service';
import { IconComponent } from '../../shared/icon/icon.component';
import { NotificationsPanelComponent } from '../notifications-panel/notifications-panel.component';
import { TimeTrackerComponent } from '../time-tracker/time-tracker.component';

type CountKey = 'ready' | 'replies' | 'followUps';

interface NavItem {
  label: string;
  icon: string;
  route: string;
  /** Shown with any one of these permissions (ADR 0016 role-based navigation). */
  permission?: string | string[];
  exact?: boolean;
  /** Other pages that belong to this item (ADR 0017): a lead opened from it, research resumed from it. */
  also?: (url: string) => boolean;
  /** A live count of the work waiting here (ADR 0020). */
  count?: CountKey;
}

interface NavSection {
  title: string | null;
  items: NavItem[];
  /** The section is a sequence of steps: its items are numbered in order. */
  steps?: boolean;
}

// A lead or a piece of research keeps the menu item it was opened from selected.
const fromLeads = (url: string) => url.startsWith('/app/work/') && /[?&]from=leads\b/.test(url);
const fromConversations = (url: string) => url.startsWith('/app/work/') && /[?&]from=conversations\b/.test(url);
const fromFollowUps = (url: string) => url.startsWith('/app/work/') && !fromLeads(url) && !fromConversations(url);
const research = (url: string) => /^\/app\/qualify\/(?!new)/.test(url);

const TODAY: NavItem = { label: 'Today', icon: 'sun', route: '/app/my-work' };

/**
 * V2 navigation (ADR 0020): the work is a short sequence of steps, shown in
 * order with how much waits at each, so where to go next is never a guess.
 * Records and management pages sit below. The server enforces the real
 * boundaries; this only decides what to show.
 */
const OUTREACH: NavSection[] = [
  { title: null, items: [TODAY] },
  {
    title: 'Outreach', steps: true, items: [
      { label: 'Find businesses', icon: 'search', route: '/app/search', permission: 'leads.search' },
      { label: 'Reach out', icon: 'send', route: '/app/session', permission: 'outreach.create', count: 'ready' },
      { label: 'Replies', icon: 'message', route: '/app/outreach', permission: 'outreach.read', count: 'replies', also: fromConversations },
      { label: 'Follow-ups', icon: 'clock', route: '/app/follow-ups', permission: 'outreach.read', count: 'followUps', also: fromFollowUps },
    ],
  },
  {
    title: 'Records', items: [
      { label: 'Businesses', icon: 'leads', route: '/app/leads', permission: 'leads.read', also: fromLeads },
      { label: 'Clients', icon: 'folder', route: '/app/clients', permission: ['projects.manage', 'clients.onboard'] },
      { label: 'Numbers', icon: 'chart-bar', route: '/app/sales/reports', permission: ['outreach.read', 'sales.view_team', 'dashboard.view'] },
    ],
  },
];

const MANAGE: NavSection = {
  title: 'Manage', items: [
    { label: 'Team work', icon: 'users', route: '/app/team-work', permission: ['team.review_work', 'sales.approve_close'] },
    { label: 'Dashboard', icon: 'dashboard', route: '/app/dashboard', permission: 'dashboard.view' },
    { label: 'Domains', icon: 'globe', route: '/app/domains', permission: 'domains.view' },
  ],
};

const MENUS: Record<'outreach' | 'qualifier' | 'client_manager', NavSection[]> = {
  outreach: OUTREACH,
  qualifier: [
    { title: null, items: [{ ...TODAY, also: research }] },
    {
      title: 'Research', steps: true, items: [
        { label: 'Find businesses', icon: 'search', route: '/app/search', permission: 'leads.search' },
        { label: 'Qualify businesses', icon: 'play', route: '/app/qualify', permission: 'qualification.work', exact: true },
      ],
    },
    { title: null, items: [{ label: 'Add a business', icon: 'plus', route: '/app/qualify/new', permission: 'qualification.work' }] },
  ],
  client_manager: [
    { title: null, items: [TODAY] },
    {
      title: 'Clients', items: [
        { label: 'Clients', icon: 'folder', route: '/app/clients', permission: ['projects.manage', 'clients.onboard'] },
        { label: 'Domains', icon: 'globe', route: '/app/domains', permission: 'domains.view' },
      ],
    },
  ],
};

// People without one of the work roles (designers, developers…) keep the general menu.
const GENERAL: NavItem[] = [
  { label: 'Dashboard', icon: 'dashboard', route: '/app/dashboard', permission: 'dashboard.view' },
  { label: 'Clients', icon: 'folder', route: '/app/clients', permission: 'projects.view' },
  { label: 'Domains', icon: 'globe', route: '/app/domains', permission: 'domains.view' },
];

const SWITCH_LABELS: Record<WorkRole, string> = { sales: 'Outreach', admin: 'Outreach', qualifier: 'Research', client_manager: 'Onboarding' };

@Component({
  selector: 'app-sidebar',
  standalone: true,
  imports: [RouterLink, RouterLinkActive, IconComponent, NotificationsPanelComponent, TimeTrackerComponent],
  templateUrl: './sidebar.component.html',
  styleUrl: './sidebar.component.scss',
})
export class SidebarComponent implements OnInit, OnDestroy {
  auth = inject(AuthService);
  org = inject(OrganizationContextService);
  notifications = inject(NotificationService);
  readonly workMode = inject(WorkModeService);
  private readonly navCounts = inject(NavCountsService);
  readonly quickFind = inject(QuickFindService);
  readonly isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  private readonly router = inject(Router);
  closeMobile = output<void>();

  readonly switchLabels = SWITCH_LABELS;
  /** The current address, for items that also cover pages opened from them. */
  readonly url = toSignal(this.router.events.pipe(filter((e) => e instanceof NavigationEnd), map(() => this.router.url), startWith(this.router.url)), { initialValue: this.router.url });

  /** Outreach and admin share one menu, so the switch only offers real choices. */
  readonly modes = computed<WorkRole[]>(() => {
    const all = this.workMode.available();
    return all.filter((m) => !(m === 'admin' && all.includes('sales')));
  });

  isMode(m: WorkRole): boolean {
    const current = this.workMode.mode();
    return current === m || (m === 'sales' && current === 'admin');
  }

  alsoActive(item: NavItem): boolean {
    return Boolean(item.also?.(this.url()));
  }

  count(item: NavItem): number | null {
    return item.count ? this.navCounts.counts()[item.count] : null;
  }

  readonly navSections = computed<NavSection[]>(() => {
    const employee = this.org.membership()?.membershipType === 'employee';
    const mode = this.workMode.mode();
    const allowed = (item: NavItem) => !item.permission || this.org.hasAnyPermission(Array.isArray(item.permission) ? item.permission : [item.permission]);
    let sections: NavSection[];
    if (!mode || !employee) sections = [{ title: null, items: GENERAL }];
    else if (mode === 'sales' || mode === 'admin') sections = this.workMode.available().includes('admin') ? [...MENUS.outreach, MANAGE] : MENUS.outreach;
    else sections = MENUS[mode];
    return [
      ...sections.map((s) => ({ ...s, items: s.items.filter(allowed) })).filter((s) => s.items.length),
      { title: null, items: [{ label: 'Settings', icon: 'settings', route: '/app/settings' }] },
    ];
  });

  setMode(mode: WorkRole): void {
    this.workMode.set(mode);
    this.router.navigate(['/app/my-work']);
    this.closeMobile.emit();
  }

  readonly showNotifications = signal(false);
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  ngOnInit() {
    this.notifications.refreshUnreadCount();
    this.navCounts.start(this.router);
    // Keep the bell's unread count current while the app is open.
    this.pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') this.notifications.refreshUnreadCount();
    }, 60000);
  }

  ngOnDestroy() {
    if (this.pollTimer) clearInterval(this.pollTimer);
  }

  toggleNotifications() {
    this.showNotifications.set(!this.showNotifications());
  }

  closeNotifications() {
    this.showNotifications.set(false);
    this.closeMobile.emit();
  }

  logout() {
    this.auth.logout();
  }
}
