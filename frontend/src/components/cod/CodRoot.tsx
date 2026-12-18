'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  LayoutDashboard, Package, Receipt, Wallet, BarChart3, CreditCard, Settings, BookImage, LogOut, Banknote, Coins, MoreHorizontal, LayoutGrid, Home, MessageCircle,
} from 'lucide-react';
import { useAuthHydrated, useAuthStore } from '../../hooks/useAuth';
import api from '../../lib/api';
import { CodI18nProvider, useT } from '../../lib/cod/i18n/client';
import { itemLabelsFor } from '../../lib/cod/business-types';
import { normalizeHex, readableTextColor } from '../../lib/cod/brand';
import { daysRemaining, orderAllowance, planLabel } from '../../lib/cod/plans';
import type { CodMe } from '../../lib/cod/session';
import type { Business } from '../../lib/cod/types';
import { MascotState } from '../brand/Mascot';
import ProductSwitcher from '../platform/ProductSwitcher';
import { hubUrl } from '../../lib/platform';
import { CodContextProvider } from './CodContext';
import { useCodCan, type CodCapability } from '../../lib/cod/capabilities';
import { LanguageSwitcher, codHref } from './bits';
import { Badge, Button, cn } from './ui';

/** COD's own colour until a business has picked one. */
const COD_BLUE = '#2563eb';
/** The only page a locked account can open (trial over without the KadeHub setup and a paid plan). */
const GATE_EXEMPT = ['/billing'];

/** Path inside COD ("/orders"), whether served at cod.kadehub.com/orders or localhost/cod/orders. */
export function useCodPath() {
  const pathname = usePathname() || '/';
  // Strip "/cod" whenever present: on plain localhost it's in the URL, and during server rendering of the
  // subdomain rewrite usePathname() reports the internal /cod/... path. (The proxy never serves /cod/... on cod.)
  if (pathname === '/cod' || pathname.startsWith('/cod/')) return pathname.slice(4) || '/';
  return pathname;
}

function BrandStyle({ color }: { color: string }) {
  const brand = normalizeHex(color);
  // A <style> rule on :root (not a wrapper style) so the Modal portal picks it up too; validated #rrggbb
  return <style>{`:root{--cod-primary:${brand};--cod-primary-fg:${readableTextColor(brand)};}`}</style>;
}

export default function CodRoot({ children }: { children: React.ReactNode }) {
  return (
    <CodI18nProvider>
      <CodGate>{children}</CodGate>
    </CodI18nProvider>
  );
}

function CodGate({ children }: { children: React.ReactNode }) {
  const t = useT();
  const router = useRouter();
  const path = useCodPath();
  const hydrated = useAuthHydrated();
  const token = useAuthStore(s => s.token);
  const [me, setMe] = useState<CodMe | null>(null);
  const [failed, setFailed] = useState(false);
  const isRegister = path === '/register';
  // cod.kadehub.com/ is the public landing page; the app itself starts at /dashboard
  const isLanding = path === '/';

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const { data } = await api.get<CodMe>('/cod/me');
      setMe(data);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    if (!hydrated || isRegister || isLanding) return;
    if (!token) { window.location.href = '/login'; return; }
    load();
  }, [hydrated, token, isRegister, isLanding, load]);

  // Route gates: no COD yet → set-up wizard; lapsed plan → billing
  const needsSetup = !!me && (!me.enabled || !me.business);
  const lapsed = !!me && me.enabled && !!me.business && !me.active && !GATE_EXEMPT.includes(path);
  useEffect(() => {
    if (needsSetup) router.replace(codHref('/register'));
    else if (lapsed) router.replace(codHref('/billing'));
  }, [needsSetup, lapsed, router]);

  const labels = useMemo(() => itemLabelsFor(me?.business?.business_type, t), [me?.business?.business_type, t]);

  if (isRegister || isLanding) {
    return <><BrandStyle color={COD_BLUE} />{children}</>;
  }

  if (failed) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-ink-50 px-4">
        <BrandStyle color={COD_BLUE} />
        <MascotState variant="error" title={t('app.loadErrorTitle')} description={t('app.loadErrorBody')}
          action={<Button onClick={load}>{t('common.retry')}</Button>} />
      </div>
    );
  }

  if (!me || needsSetup || lapsed) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-ink-50 px-4">
        <BrandStyle color={me?.business?.brand_color ?? COD_BLUE} />
        <MascotState variant="loading" size="sm" title={t('app.loading')} />
      </div>
    );
  }

  const value = { me: me as CodMe & { business: Business }, labels, refresh: load };
  return (
    <CodContextProvider value={value}>
      <BrandStyle color={me.business!.brand_color} />
      <Shell me={value.me} itemsLabel={labels.plural} path={path}>{children}</Shell>
    </CodContextProvider>
  );
}

/** Menu entries; `cap` hides an entry from roles without that capability (lib/cod/capabilities). */
function navItems(t: ReturnType<typeof useT>, itemsLabel: string): { href: string; label: string; icon: typeof LayoutDashboard; cap?: CodCapability }[] {
  return [
    { href: '/dashboard', label: t('nav.dashboard'), icon: LayoutDashboard, cap: 'reports' },
    { href: '/items', label: itemsLabel, icon: Package },
    { href: '/orders', label: t('nav.orders'), icon: Receipt },
    { href: '/whatsapp', label: t('nav.whatsapp'), icon: MessageCircle, cap: 'whatsapp' },
    { href: '/credit', label: t('nav.credit'), icon: Banknote, cap: 'credit' },
    { href: '/courier-cash', label: t('nav.courierCash'), icon: Coins, cap: 'reports' },
    { href: '/catalog', label: t('nav.catalog'), icon: BookImage },
    { href: '/expenses', label: t('nav.expenses'), icon: Wallet, cap: 'expenses' },
    { href: '/reports', label: t('nav.reports'), icon: BarChart3, cap: 'reports' },
    { href: '/billing', label: t('nav.billing'), icon: CreditCard, cap: 'personal_finance' },
    { href: '/settings', label: t('nav.settings'), icon: Settings },
  ];
}

function Shell({ me, itemsLabel, path, children }: { me: CodMe & { business: Business }; itemsLabel: string; path: string; children: React.ReactNode }) {
  const t = useT();
  const logout = useAuthStore(s => s.logout);
  const can = useCodCan();
  const nav = navItems(t, itemsLabel).filter(n => !n.cap || can(n.cap));
  const isActive = (href: string) => path === href || path.startsWith(`${href}/`);
  const sub = me.subscription!;
  const trialDaysLeft = sub.status === 'trialing' ? daysRemaining(sub.trial_ends_at) : null;
  const allowance = orderAllowance(me.usage);
  const signOut = () => { logout(); window.location.href = '/login'; };
  const b = me.business;

  return (
    <div className="flex min-h-screen bg-ink-50">
      <aside className="hidden w-60 shrink-0 flex-col border-r border-ink-200 bg-white md:flex">
        <div className="flex h-14 items-center gap-2 border-b border-ink-100 px-4">
          <Link href={codHref('/dashboard')} className="flex min-w-0 items-center gap-2">
            {b.logo_url
              // eslint-disable-next-line @next/next/no-img-element
              ? <img src={b.logo_url} alt="" className="h-7 w-7 shrink-0 rounded object-contain" />
              : <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[color:var(--cod-primary)] text-xs font-extrabold text-[color:var(--cod-primary-fg)]">{b.name.slice(0, 1).toUpperCase()}</span>}
            <span className="truncate text-sm font-bold text-ink-900">{b.name || 'KadeHub COD'}</span>
          </Link>
        </div>
        <nav className="flex-1 space-y-0.5 overflow-y-auto p-3">
          {nav.map(({ href, label, icon: Icon }) => (
            <Link key={href} href={codHref(href)}
              className={cn('flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors',
                isActive(href) ? 'bg-[color:var(--cod-primary)] text-[color:var(--cod-primary-fg)]' : 'text-ink-600 hover:bg-ink-50 hover:text-ink-900')}>
              <Icon size={17} /> {label}
            </Link>
          ))}
        </nav>
        <div className="border-t border-ink-100 p-3">
          <ProductSwitcher current="cod" label={t('common.apps')} />
          <a href={codHref('/')} className="block px-3 pt-2 text-2xs text-ink-400 hover:text-ink-600">KadeHub COD</a>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 border-b border-ink-200 bg-white/95 backdrop-blur">
          <div className="flex h-14 items-center justify-between gap-3 px-4">
            <div className="flex min-w-0 items-center gap-2">
              {b.logo_url && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={b.logo_url} alt="" className="h-6 w-6 shrink-0 rounded object-contain md:hidden" />
              )}
              <p className="truncate text-sm font-semibold text-ink-800">{b.name}</p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Badge tone={sub.status === 'past_due' || sub.status === 'canceled' ? 'red' : 'gray'} className="hidden sm:inline-flex">
                {planLabel(t, { id: me.plan!.key, name: me.plan!.name })} · {t(`subStatus.${sub.status}`)}
              </Badge>
              <LanguageSwitcher />
              <Button variant="ghost" size="icon" aria-label={t('common.signOut')} title={t('common.signOut')} onClick={signOut}>
                <LogOut />
              </Button>
            </div>
          </div>
        </header>

        {trialDaysLeft !== null && trialDaysLeft <= 5 && (
          <div className="bg-amber-100 px-4 py-2 text-center text-sm text-amber-900">
            {trialDaysLeft === 0 ? t('app.trialEndsToday') : t.n('app.trialEndsIn', trialDaysLeft)}{' '}
            <Link href={codHref('/billing')} className="font-semibold underline underline-offset-4">{t('app.viewPlans')}</Link>
          </div>
        )}
        {allowance.state !== 'ok' && (
          <div role={allowance.state === 'warn' ? 'status' : 'alert'}
            className={cn('px-4 py-2 text-center text-sm', allowance.state === 'warn' ? 'bg-amber-100 text-amber-900' : 'bg-red-100 text-red-900')}>
            {allowance.state === 'warn' && t.n('app.ordersLeft', allowance.left, { limit: allowance.limit })}
            {allowance.state === 'grace' && t.n('app.ordersGrace', allowance.left, { limit: allowance.limit })}
            {allowance.state === 'blocked' && t('app.ordersBlocked', { limit: allowance.limit })}{' '}
            {can('personal_finance') ? (
              <Link href={codHref('/billing')} className="font-semibold underline underline-offset-4">{t(me.topup ? 'app.addOrders' : 'app.viewPlans')}</Link>
            ) : t('app.askOwner')}
          </div>
        )}
        {/* Bottom padding on phones keeps content clear of the bottom nav and the safe area */}
        <main className="flex-1 p-4 pb-[calc(5rem+env(safe-area-inset-bottom))] md:p-6">{children}</main>
      </div>

      <MobileNav nav={nav} isActive={isActive} moreLabel={t('xp.navMore')} appsLabel={t('common.apps')} homeLabel={t('common.kadehubHome')} />
    </div>
  );
}

/** Main destinations shown in the phone bottom nav, in priority order; everything else goes under "More". */
const BOTTOM_NAV_ORDER = ['/dashboard', '/orders', '/expenses', '/credit', '/items'];

function MobileNav({ nav, isActive, moreLabel, appsLabel, homeLabel }: {
  nav: ReturnType<typeof navItems>; isActive: (href: string) => boolean; moreLabel: string; appsLabel: string; homeLabel: string;
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const path = useCodPath();
  useEffect(() => setMoreOpen(false), [path]);
  const primary = BOTTOM_NAV_ORDER.map(h => nav.find(n => n.href === h)).filter(Boolean).slice(0, 4) as typeof nav;
  const rest = nav.filter(n => !primary.includes(n));
  const moreActive = rest.some(n => isActive(n.href));

  return (
    <>
      {moreOpen && (
        <div className="fixed inset-0 z-40 md:hidden" onClick={() => setMoreOpen(false)} aria-hidden>
          <div className="absolute inset-0 bg-ink-900/30" />
        </div>
      )}
      {moreOpen && (
        <div className="fixed inset-x-0 z-50 mx-2 rounded-2xl border border-ink-200 bg-white p-2 shadow-lg md:hidden"
          style={{ bottom: 'calc(env(safe-area-inset-bottom) + 4.25rem)' }}>
          <ul className="grid grid-cols-3 gap-1">
            {rest.map(({ href, label, icon: Icon }) => (
              <li key={href}>
                <Link href={codHref(href)} className={cn('flex min-h-[64px] flex-col items-center justify-center gap-1 rounded-xl px-1 text-center text-xs font-semibold',
                  isActive(href) ? 'bg-ink-100 text-ink-900' : 'text-ink-600 hover:bg-ink-50')}>
                  <Icon size={19} /> {label}
                </Link>
              </li>
            ))}
          </ul>
          {/* The sidebar's app switcher isn't shown on phones, so the way out of COD lives here */}
          <div className="mt-1 grid grid-cols-2 gap-1 border-t border-ink-100 pt-1">
            <a href={hubUrl('/apps')} className="flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl text-xs font-semibold text-ink-600 hover:bg-ink-50">
              <LayoutGrid size={16} /> {appsLabel}
            </a>
            <a href={hubUrl('/')} className="flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl text-xs font-semibold text-ink-600 hover:bg-ink-50">
              <Home size={16} /> {homeLabel}
            </a>
          </div>
        </div>
      )}
      <nav className="fixed inset-x-0 bottom-0 z-40 border-t border-ink-200 bg-white/95 backdrop-blur md:hidden"
        style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
        <ul className="grid h-16" style={{ gridTemplateColumns: `repeat(${primary.length + (rest.length ? 1 : 0)}, minmax(0, 1fr))` }}>
          {primary.map(({ href, label, icon: Icon }) => (
            <li key={href}>
              <Link href={codHref(href)} aria-current={isActive(href) ? 'page' : undefined}
                className={cn('flex h-full flex-col items-center justify-center gap-0.5 text-[11px] font-semibold',
                  isActive(href) ? 'text-[color:var(--cod-primary)]' : 'text-ink-500')}>
                <Icon size={20} /> <span className="max-w-full truncate px-1">{label}</span>
              </Link>
            </li>
          ))}
          {rest.length > 0 && (
            <li>
              <button type="button" onClick={() => setMoreOpen(o => !o)} aria-expanded={moreOpen}
                className={cn('flex h-full w-full flex-col items-center justify-center gap-0.5 text-[11px] font-semibold',
                  moreActive || moreOpen ? 'text-[color:var(--cod-primary)]' : 'text-ink-500')}>
                <MoreHorizontal size={20} /> {moreLabel}
              </button>
            </li>
          )}
        </ul>
      </nav>
    </>
  );
}
