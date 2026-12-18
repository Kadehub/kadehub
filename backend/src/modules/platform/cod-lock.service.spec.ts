import { decideCodAccess } from './cod-lock.service';

const NOW = new Date('2026-12-17T10:00:00Z');
const DAY = 86_400_000;
const before = new Date(NOW.getTime() - DAY);
const after = new Date(NOW.getTime() + DAY);
const decide = (f: Partial<Parameters<typeof decideCodAccess>[0]>) =>
  decideCodAccess({ trialEndsAt: after, setupPaid: false, setupWaived: false, planPaid: false, ...f }, NOW);

describe('COD trial and lock', () => {
  it('stays open during the trial, with nothing paid', () => {
    expect(decide({})).toMatchObject({ locked: false, in_trial: true, setup_done: false, plan_paid: false });
  });

  it('locks after the trial when nothing is paid', () => {
    expect(decide({ trialEndsAt: before }).locked).toBe(true);
  });

  it('locks after the trial with only the setup or only a plan', () => {
    expect(decide({ trialEndsAt: before, setupPaid: true }).locked).toBe(true);
    expect(decide({ trialEndsAt: before, planPaid: true }).locked).toBe(true);
  });

  it('opens after the trial with the setup and a plan', () => {
    expect(decide({ trialEndsAt: before, setupPaid: true, planPaid: true }).locked).toBe(false);
  });

  it('counts a waived setup like a paid one', () => {
    const a = decide({ trialEndsAt: before, setupWaived: true, planPaid: true });
    expect(a).toMatchObject({ locked: false, setup_done: true, setup_waived: true });
  });

  it('treats the exact end of the trial as over', () => {
    expect(decide({ trialEndsAt: NOW }).locked).toBe(true);
  });
});
