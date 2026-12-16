'use client';
import { useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { useAuthStore } from '../../hooks/useAuth';
import api from '../../lib/api';
import Link from 'next/link';
import KadeHubLogo from '../../components/ui/KadeHubLogo';
import {
  LayoutDashboard, Store, CreditCard, Package,
  LogOut, ChevronRight, ShieldCheck, BarChart2, Settings,
  Tag, Megaphone, Activity, Banknote, FileText, ClipboardList, DollarSign, Menu, Briefcase, Users, Truck, History, Mail, MapPin, MessageCircle,
} from 'lucide-react';

const NAV = [
  {
    group: 'Overview',
    items: [
      { href: '/super-admin', label: 'Dashboard', icon: LayoutDashboard, exact: true },
      { href: '/super-admin/analytics', label: 'Analytics', icon: BarChart2 },
    ],
  },
  {
    group: 'Management',
    items: [
      { href: '/super-admin/shops', label: 'All Shops', icon: Store },
      { href: '/super-admin/users', label: 'People', icon: Users },
      { href: '/super-admin/cod', label: 'COD Directory', icon: Truck },
      { href: '/super-admin/whatsapp', label: 'WhatsApp Approvals', icon: MessageCircle },
      { href: '/super-admin/couriers', label: 'Couriers', icon: MapPin },
      { href: '/super-admin/payments', label: 'Payment Slips', icon: Banknote },
      { href: '/super-admin/invoices', label: 'Invoices', icon: FileText },
      { href: '/super-admin/quotations', label: 'Quotations', icon: ClipboardList },
      { href: '/super-admin/revenue', label: 'Revenue', icon: DollarSign },
      { href: '/super-admin/transactions', label: 'Transactions', icon: CreditCard },
      { href: '/super-admin/packages', label: 'Packages', icon: Package },
      { href: '/super-admin/coupons', label: 'Coupons', icon: Tag },
      { href: '/super-admin/tasks', label: 'Marketplace', icon: Briefcase },
    ],
  },
  {
    group: 'Communication',
    items: [
      { href: '/super-admin/announcements', label: 'Announcements', icon: Megaphone },
      { href: '/super-admin/email-agent', label: 'Email Agent', icon: Mail },
    ],
  },
  {
    group: 'System',
    items: [
      { href: '/super-admin/activity', label: 'Activity Log', icon: History },
      { href: '/super-admin/api-monitor', label: 'API Monitor', icon: Activity },
      { href: '/super-admin/settings', label: 'Settings', icon: Settings },
    ],
  },
];

export default function SuperAdminLayout({ children }: { children: React.ReactNode }) {
  const { user, token, logout } = useAuthStore();
  const router = useRouter();
  const pathname = usePathname();
  const [hydrated, setHydrated] = useState(false);
  const [pendingSlips, setPendingSlips] = useState(0);
  const [newQuotes, setNewQuotes] = useState(0);
  const [emailsToReview, setEmailsToReview] = useState(0);
  const [waToReview, setWaToReview] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(false);

  const isLogin = pathname === '/super-admin/login';

  useEffect(() => setHydrated(true), []);
  useEffect(() => {
    if (!hydrated || isLogin || user?.role !== 'SUPER_ADMIN') return;
    api.get('/super-admin/bank-transfers/pending-count')
      .then(r => setPendingSlips(r.data?.count || 0))
      .catch(() => {});
    api.get('/super-admin/quotations/new-count')
      .then(r => setNewQuotes(r.data?.count || 0))
      .catch(() => {});
    api.get('/super-admin/email-agent/emails/pending-count')
      .then(r => setEmailsToReview(r.data?.count || 0))
      .catch(() => {});
    api.get('/super-admin/whatsapp/pending-count')
      .then(r => setWaToReview(r.data?.count || 0))
      .catch(() => {});
  }, [hydrated, user, pathname, isLogin]);
  useEffect(() => {
    if (hydrated && !isLogin && (!token || user?.role !== 'SUPER_ADMIN')) {
      router.replace('/super-admin/login');
    }
  }, [hydrated, token, user, isLogin, router]);

  if (isLogin) return <>{children}</>;
  if (!hydrated || !token || user?.role !== 'SUPER_ADMIN') return null;

  return (
    <div className="flex h-screen overflow-hidden bg-ink-50" style={{ background: '#F1F5F9' }}>
      {/* Mobile overlay */}
      {sidebarOpen && (
        <div className="fixed inset-0 z-40 bg-black/40 lg:hidden" onClick={() => setSidebarOpen(false)} />
      )}
      {/* Sidebar */}
      <aside className={`fixed inset-y-0 left-0 z-50 lg:static lg:z-auto w-60 flex-shrink-0 flex flex-col h-full border-r border-ink-200 bg-white transition-transform duration-300 ${
        sidebarOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
      }`}>
        {/* Logo */}
        <div className="flex-shrink-0 px-4 py-4 border-b border-ink-100">
          <KadeHubLogo width={168} variant="full" theme="color" />
        </div>

        {/* Super Admin badge */}
        <div className="flex-shrink-0 mx-3 mt-4 mb-2 px-3 py-2.5 rounded-xl border"
          style={{ background: '#E0F2F1', borderColor: '#B2DFDB' }}>
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg flex items-center justify-center text-sm font-bold text-white flex-shrink-0"
              style={{ background: 'linear-gradient(135deg,#00796B,#00796B)' }}>
              <ShieldCheck size={16} />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-semibold truncate" style={{ color: '#0F172A' }}>{user?.name}</p>
              <p className="text-2xs font-semibold" style={{ color: '#00796B' }}>SUPER ADMIN</p>
            </div>
          </div>
        </div>

        {/* Nav */}
        <nav className="flex-1 overflow-y-auto px-3 py-2 space-y-4">
          {NAV.map((group) => (
            <div key={group.group}>
              <p className="px-3 mb-1 text-2xs font-semibold uppercase tracking-widest text-ink-400">
                {group.group}
              </p>
              <div className="space-y-0.5">
                {group.items.map(({ href, label, icon: Icon, exact }) => {
                  const active = exact ? pathname === href : pathname.startsWith(href);
                  return (
                    <Link key={href} href={href} onClick={() => setSidebarOpen(false)}
                      className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-all group ${
                        active ? 'text-white' : 'text-ink-600 hover:bg-ink-50 hover:text-ink-900'
                      }`}
                      style={active ? { background: 'linear-gradient(135deg,#00796B,#00796B)' } : {}}>
                      <Icon size={17} style={active ? { color: 'white' } : {}} className={active ? '' : 'text-ink-400 group-hover:text-ink-600'} />
                      <span className="flex-1">{label}</span>
                      {href === '/super-admin/payments' && pendingSlips > 0 && (
                        <span className="min-w-[18px] h-[18px] px-1 rounded-full text-2xs font-bold flex items-center justify-center"
                          style={{ background: active ? 'rgba(255,255,255,0.25)' : '#F59E0B', color: active ? 'white' : '#0a2e25' }}>
                          {pendingSlips}
                        </span>
                      )}
                      {href === '/super-admin/quotations' && newQuotes > 0 && (
                        <span className="min-w-[18px] h-[18px] px-1 rounded-full text-2xs font-bold flex items-center justify-center"
                          style={{ background: active ? 'rgba(255,255,255,0.25)' : '#F59E0B', color: active ? 'white' : '#0a2e25' }}>
                          {newQuotes}
                        </span>
                      )}
                      {href === '/super-admin/whatsapp' && waToReview > 0 && (
                        <span className="min-w-[18px] h-[18px] px-1 rounded-full text-2xs font-bold flex items-center justify-center"
                          style={{ background: active ? 'rgba(255,255,255,0.25)' : '#F59E0B', color: active ? 'white' : '#0a2e25' }}>
                          {waToReview}
                        </span>
                      )}
                      {href === '/super-admin/email-agent' && emailsToReview > 0 && (
                        <span className="min-w-[18px] h-[18px] px-1 rounded-full text-2xs font-bold flex items-center justify-center"
                          style={{ background: active ? 'rgba(255,255,255,0.25)' : '#F59E0B', color: active ? 'white' : '#0a2e25' }}>
                          {emailsToReview}
                        </span>
                      )}
                      {active && <ChevronRight size={14} className="opacity-60" />}
                    </Link>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        {/* Logout */}
        <div className="flex-shrink-0 px-3 py-3 border-t border-ink-100">
          <button
            onClick={() => { logout(); router.replace('/super-admin/login'); }}
            className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium text-ink-500 hover:bg-red-50 hover:text-red-600 transition-all group">
            <LogOut size={17} className="group-hover:text-red-500 transition-colors" />
            Sign Out
          </button>
        </div>
      </aside>

      {/* Main content */}
      <div className="flex flex-col flex-1 min-w-0 overflow-hidden w-full">
        {/* Top bar */}
        <header className="flex-shrink-0 h-14 bg-white border-b border-ink-200 flex items-center justify-between px-4 lg:px-6">
          <div className="flex items-center min-w-0">
            <button className="lg:hidden mr-2 p-1.5 rounded-lg hover:bg-ink-100 text-ink-500 flex-shrink-0" onClick={() => setSidebarOpen(true)}>
              <Menu size={20} />
            </button>
            <div className="min-w-0">
              <h1 className="text-base font-semibold text-ink-800 truncate">Platform Administration</h1>
              <p className="text-2xs text-ink-400 hidden sm:block">
                {new Date().toLocaleDateString('en-LK', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold flex-shrink-0"
            style={{ background: '#E0F2F1', color: '#00796B' }}>
            <ShieldCheck size={13} />
            <span className="hidden sm:inline">Super Admin Portal</span>
          </div>
        </header>
        <main className="flex-1 overflow-y-auto p-4 lg:p-6">{children}</main>
      </div>
    </div>
  );
}
