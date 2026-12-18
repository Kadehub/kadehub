import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { COD_MIGRATIONS } from '../../../database/migrations-cod';
import { KADEHUB_SETUP } from '../../cod/cod-plans';
import { CodLockService } from '../cod-lock.service';

/**
 * The COD trial and lock against a real database: migration 106 and the SQL that decides the lock.
 *
 * Set COD_TEST_MYSQL_URL and/or COD_TEST_PG_URL (a database of its own: it drops tables, so its name must contain "test").
 */
const TARGETS = [
  ['mysql', process.env.COD_TEST_MYSQL_URL],
  ['postgres', process.env.COD_TEST_PG_URL],
].filter(([, url]) => url) as Array<['mysql' | 'postgres', string]>;

const DAY = 86_400_000;
const OLD = 1; // a COD account from before the lock
const OTHER = 2; // has POS only
const NEW = 3; // signs up after the lock

(TARGETS.length ? describe : describe.skip).each(TARGETS.length ? TARGETS : [['none', '']])('COD trial and lock on %s', (type, url) => {
  let ds: DataSource;
  let lock: CodLockService;
  const migration = COD_MIGRATIONS.find(m => m.id === '106_cod_trial_lock')!;
  const q = (sql: string, params: unknown[] = []) => {
    let i = 0;
    return ds.query(type === 'postgres' ? sql.replace(/\?/g, () => `$${++i}`) : sql, params);
  };
  const pkg = async (slug: string) => (await q('SELECT id FROM package WHERE slug = ?', [slug]))[0].id;

  beforeAll(async () => {
    if (!new URL(url).pathname.toLowerCase().includes('test')) throw new Error('Refusing to run: the database name must contain "test"');
    ds = new DataSource({ type: type as any, url, synchronize: false } as any);
    await ds.initialize();
    const pg = type === 'postgres';
    for (const t of ['cod_access', 'payment_transaction', 'subscription', 'package', 'tenant']) await ds.query(`DROP TABLE IF EXISTS ${t}`);
    const id = pg ? 'SERIAL PRIMARY KEY' : 'INT NOT NULL AUTO_INCREMENT PRIMARY KEY';
    const ts = pg ? 'TIMESTAMP' : 'DATETIME';
    // Just the columns the lock reads
    await ds.query(`CREATE TABLE tenant (id ${id}, name VARCHAR(255) NOT NULL)`);
    await ds.query(`CREATE TABLE package (id ${id}, slug VARCHAR(100) NOT NULL)`);
    await ds.query(`CREATE TABLE subscription (id ${id}, tenant_id INT NOT NULL, package_id INT NULL, product VARCHAR(20) NOT NULL, status VARCHAR(20) NOT NULL, payment_status VARCHAR(20) NOT NULL, expires_at ${ts} NULL)`);
    await ds.query(`CREATE TABLE payment_transaction (id ${id}, tenant_id INT NOT NULL, package_id INT NOT NULL, status VARCHAR(20) NOT NULL)`);
    for (const [tid, name] of [[OLD, 'Old Shop'], [OTHER, 'POS Shop'], [NEW, 'New Shop']] as const) await q('INSERT INTO tenant (id, name) VALUES (?, ?)', [tid, name]);
    for (const slug of ['cod-free', 'cod-growth', KADEHUB_SETUP.slug]) await q('INSERT INTO package (slug) VALUES (?)', [slug]);
    await q(`INSERT INTO subscription (tenant_id, package_id, product, status, payment_status) VALUES (?, ?, 'cod', 'active', 'paid')`, [OLD, await pkg('cod-free')]);
    await q(`INSERT INTO subscription (tenant_id, product, status, payment_status) VALUES (?, 'pos', 'active', 'trial')`, [OTHER]);
    // Twice: a run that stopped halfway must be able to run again
    await migration.up(ds, type);
    await migration.up(ds, type);
    lock = new CodLockService(ds);
  }, 60_000);

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  it('106 gave every existing COD account 14 days from today, and nobody else', async () => {
    const rows = await q('SELECT tenant_id, trial_ends_at FROM cod_access ORDER BY tenant_id');
    expect(rows.map((r: any) => Number(r.tenant_id))).toEqual([OLD]);
    const days = (new Date(rows[0].trial_ends_at).getTime() - Date.now()) / DAY;
    expect(days).toBeGreaterThan(13.9);
    expect(days).toBeLessThanOrEqual(14 + 1000 / DAY); // MySQL DATETIME rounds to the nearest second
  });

  it('is open during the trial with nothing paid', async () => {
    expect(await lock.state(OLD)).toMatchObject({ locked: false, in_trial: true, setup_done: false, plan_paid: false });
  });

  it('starts a trial for an account that has none, once', async () => {
    const first = await lock.state(NEW);
    expect(first.in_trial).toBe(true);
    await lock.startTrial(NEW, new Date(Date.now() + 30 * DAY));
    expect((await lock.state(NEW)).trial_ends_at.getTime()).toBe(first.trial_ends_at.getTime());
  });

  it('locks after the trial until both the setup and a paid plan are in place', async () => {
    await q('UPDATE cod_access SET trial_ends_at = ? WHERE tenant_id = ?', [new Date(Date.now() - DAY), OLD]);
    expect((await lock.state(OLD)).locked).toBe(true);

    await q(`INSERT INTO payment_transaction (tenant_id, package_id, status) VALUES (?, ?, 'pending')`, [OLD, await pkg(KADEHUB_SETUP.slug)]);
    expect((await lock.state(OLD)).setup_done).toBe(false); // a slip waiting for approval doesn't count
    await q(`INSERT INTO payment_transaction (tenant_id, package_id, status) VALUES (?, ?, 'completed')`, [OLD, await pkg(KADEHUB_SETUP.slug)]);
    expect(await lock.state(OLD)).toMatchObject({ locked: true, setup_done: true, plan_paid: false });

    // Free isn't a paid plan
    expect((await lock.state(OLD)).plan_paid).toBe(false);
    await q('DELETE FROM subscription WHERE tenant_id = ?', [OLD]);
    await q(`INSERT INTO subscription (tenant_id, package_id, product, status, payment_status, expires_at) VALUES (?, ?, 'cod', 'active', 'paid', ?)`,
      [OLD, await pkg('cod-growth'), new Date(Date.now() + 20 * DAY)]);
    expect(await lock.state(OLD)).toMatchObject({ locked: false, setup_done: true, plan_paid: true });
  });

  it('locks again when the paid plan runs out', async () => {
    await q('UPDATE subscription SET expires_at = ? WHERE tenant_id = ?', [new Date(Date.now() - 1000), OLD]);
    expect(await lock.state(OLD)).toMatchObject({ locked: true, plan_paid: false });
    await q('UPDATE subscription SET expires_at = ? WHERE tenant_id = ?', [new Date(Date.now() + 20 * DAY), OLD]);
    expect((await lock.state(OLD)).locked).toBe(false);
  });

  it('lets the super admin waive the setup and extend the trial', async () => {
    await q('UPDATE cod_access SET trial_ends_at = ? WHERE tenant_id = ?', [new Date(Date.now() - DAY), NEW]);
    await q(`INSERT INTO subscription (tenant_id, package_id, product, status, payment_status, expires_at) VALUES (?, ?, 'cod', 'active', 'paid', ?)`,
      [NEW, await pkg('cod-growth'), new Date(Date.now() + 20 * DAY)]);
    expect((await lock.state(NEW)).locked).toBe(true);

    expect(await lock.setSetupWaived(NEW, true, 900)).toMatchObject({ locked: false, setup_done: true, setup_waived: true });
    expect(await lock.setSetupWaived(NEW, false, 900)).toMatchObject({ locked: true, setup_done: false, setup_waived: false });

    // From today when the trial is already over
    const extended = await lock.extendTrial(NEW, 7);
    expect(extended.locked).toBe(false);
    expect((extended.trial_ends_at.getTime() - Date.now()) / DAY).toBeCloseTo(7, 1);
    // From the trial's end when it is still running
    const again = await lock.extendTrial(NEW, 7);
    expect((again.trial_ends_at.getTime() - Date.now()) / DAY).toBeCloseTo(14, 1);
  });
});
