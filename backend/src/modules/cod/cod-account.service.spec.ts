import { CodAccountService } from './cod-account.service';
import { colomboMonthKey } from './cod-analytics';
import { COD_PLANS, COD_TOPUP, KADEHUB_SETUP } from './cod-plans';
import type { CodAccess } from '../platform/cod-lock.service';

/** A trial that is still running, nothing paid. */
const OPEN: CodAccess = {
  locked: false, in_trial: true, trial_ends_at: new Date(Date.now() + 86_400_000), setup_done: false, setup_waived: false, plan_paid: false,
};

/** Repo stand-in: plain-equality `where`; `count` returns a fixed number (orders this month). */
function memRepo(rows: any[] = [], count = 0) {
  const matches = (row: any, where: any) => Object.entries(where ?? {}).every(([k, v]) => row[k] === v);
  return {
    rows,
    find: async ({ where }: any = {}) => rows.filter(r => matches(r, where)),
    findOne: async ({ where }: any) => rows.find(r => matches(r, where)) ?? null,
    count: async () => count,
  };
}

const DAY = 86_400_000;
const packages = [
  ...COD_PLANS.map((p, i) => ({ id: i + 1, slug: p.slug, product: 'cod', is_active: !p.legacy, price_monthly: p.monthly_price_lkr })),
  { id: 99, slug: COD_TOPUP.slug, product: 'cod', is_active: true, price_monthly: COD_TOPUP.price_lkr },
  { id: 98, slug: KADEHUB_SETUP.slug, product: 'cod', is_active: true, price_monthly: KADEHUB_SETUP.price_lkr },
];
const pkgId = (slug: string) => packages.find(p => p.slug === slug)!.id;

function setup(sub: Record<string, unknown> | null, opts: { orders?: number; topups?: number; payments?: any[]; access?: Partial<CodAccess> } = {}) {
  const subs = sub ? [{ tenant_id: 1, product: 'cod', status: 'active', payment_status: 'paid', started_at: new Date(), ...sub }] : [];
  const topups = Array.from({ length: opts.topups ?? 0 }, () => ({ tenant_id: 1, month: colomboMonthKey(), orders: COD_TOPUP.orders }));
  const svc = new CodAccountService(
    memRepo(subs) as any, memRepo(packages) as any, memRepo([{ id: 7 }]) as any, memRepo() as any,
    memRepo() as any, memRepo([], opts.orders ?? 0) as any, memRepo(topups) as any, memRepo(opts.payments ?? []) as any,
    opts.access ? { state: async () => ({ ...OPEN, ...opts.access }) } as any : undefined,
  );
  return svc;
}

describe('COD plan state', () => {
  it('keeps Free running with no expiry, even on an old trial row', async () => {
    const state = await setup({ package_id: pkgId('cod-free'), payment_status: 'trial', expires_at: new Date(Date.now() - DAY) }).getPlanState(1);
    expect(state).toMatchObject({ status: 'active', active: true, premium: false, current_period_end: null });
    expect(state!.plan.max_orders_per_month).toBe(50);
  });

  it('drops an expired paid plan to Free instead of locking', async () => {
    const state = await setup({ package_id: pkgId('cod-growth'), expires_at: new Date(Date.now() - DAY) }).getPlanState(1);
    expect(state).toMatchObject({ active: true, premium: false });
    expect(state!.plan.key).toBe('free');
  });

  it('honours a legacy plan until it expires', async () => {
    const state = await setup({ package_id: pkgId('cod-business'), expires_at: new Date(Date.now() + DAY) }).getPlanState(1);
    expect(state!.plan.key).toBe('business');
    expect(state!.premium).toBe(true);
  });

  it('only lists plans that are for sale', async () => {
    const keys = (await setup(null).plans()).map(p => p.key);
    expect(keys).toEqual(['free', 'growth', 'scale']);
  });

  it('offers the one-time KadeHub setup until it is paid', async () => {
    const free = { package_id: pkgId('cod-free'), payment_status: 'trial' };
    const user = { sub: 7, tenant_id: 1 } as any;
    const before = (await setup(free).me(user)) as any;
    expect(before.setup).toEqual({ package_id: 98, price_lkr: 35000, paid_at: null });
    const paidAt = new Date('2026-12-01T00:00:00Z');
    const after = (await setup(free, { payments: [
      { tenant_id: 1, package_id: 98, status: 'pending', created_at: new Date() },
      { tenant_id: 1, package_id: 98, status: 'completed', created_at: paidAt },
    ] }).me(user)) as any;
    expect(after.setup.paid_at).toBe(paidAt);
  });
});

describe('COD trial and lock in the plan state', () => {
  const growth = { package_id: pkgId('cod-growth'), expires_at: new Date(Date.now() + DAY) };

  it('shows a trial with its end date until the setup and a plan are both paid', async () => {
    const state = await setup({ package_id: pkgId('cod-free') }, { access: {} }).getPlanState(1);
    expect(state).toMatchObject({ status: 'trialing', active: true, trial_ends_at: OPEN.trial_ends_at });
    expect(state!.plan.key).toBe('free');
  });

  it('is not active once the trial is over without them', async () => {
    const state = await setup({ package_id: pkgId('cod-growth'), expires_at: new Date(Date.now() + DAY) },
      { access: { locked: true, in_trial: false, plan_paid: true } }).getPlanState(1);
    expect(state).toMatchObject({ status: 'past_due', active: false, premium: false, trial_ends_at: null });
  });

  it('is active on the paid plan with the setup done', async () => {
    const state = await setup(growth, { access: { in_trial: false, setup_done: true, plan_paid: true } }).getPlanState(1);
    expect(state).toMatchObject({ status: 'active', active: true, premium: true, trial_ends_at: null });
    expect(state!.plan.key).toBe('growth');
  });

  it('runs on Free limits during the trial when the plan row was switched off', async () => {
    const state = await setup({ ...growth, status: 'inactive' }, { access: {} }).getPlanState(1);
    expect(state).toMatchObject({ active: true, status: 'trialing' });
    expect(state!.plan.key).toBe('free');
  });

  it('tells the COD app what is missing', async () => {
    const me = (await setup({ package_id: pkgId('cod-free') }, { access: { locked: true, in_trial: false, setup_done: true } })
      .me({ sub: 7, tenant_id: 1 } as any)) as any;
    expect(me.active).toBe(false);
    expect(me.access).toMatchObject({ locked: true, setup_done: true, plan_paid: false });
  });
});

describe('COD order limits', () => {
  const scale = { package_id: pkgId('cod-scale'), expires_at: new Date(Date.now() + DAY) };

  it('lets 5 grace orders through on Free, then blocks', async () => {
    const free = { package_id: pkgId('cod-free') };
    await expect(setup(free, { orders: 50 }).assertCanAddOrder(1)).resolves.toBeUndefined(); // 51st = first grace order
    await expect(setup(free, { orders: 54 }).assertCanAddOrder(1)).resolves.toBeUndefined(); // 55th = last grace order
    await expect(setup(free, { orders: 55 }).assertCanAddOrder(1)).rejects.toThrow('PLAN_LIMIT_ORDERS');
  });

  it('adds this month\'s top-ups to the plan limit, grace on top', async () => {
    await expect(setup(scale, { orders: 304, topups: 1 }).assertCanAddOrder(1)).resolves.toBeUndefined();
    await expect(setup(scale, { orders: 305, topups: 1 }).assertCanAddOrder(1)).rejects.toThrow('PLAN_LIMIT_ORDERS');
  });

  it('offers the top-up on a paid Scale plan only', async () => {
    const me: any = await setup(scale, { orders: 190 }).me({ sub: 7, tenant_id: 1 });
    expect(me.topup).toEqual({ package_id: 99, orders: 100, price_lkr: 5000 });
    expect(me.usage).toEqual({ orders_this_month: 190, orders_limit: 200, topup_orders: 0, orders_grace: 5 });

    const growth: any = await setup({ package_id: pkgId('cod-growth'), expires_at: new Date(Date.now() + DAY) }).me({ sub: 7, tenant_id: 1 });
    expect(growth.topup).toBeNull();
  });
});
