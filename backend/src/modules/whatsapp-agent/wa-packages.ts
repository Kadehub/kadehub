/**
 * What KadeHub sells for the WhatsApp AI assistant. Prices are per WhatsApp number per month and count AI replies:
 * one AI reply is one answer the assistant writes (photos included). Customer messages and staff replies are free.
 * The business pays Meta for WhatsApp itself; these prices cover the Claude cost KadeHub pays, with margin.
 *
 * Each package lives in the shared `package` table (product 'cod', hidden from the COD plan list, like the order top-up)
 * so the existing bank-transfer and OnePay checkout sells it. No imports here: migrations read this file.
 */

export interface WaAiPlanDef {
  slug: string;
  key: 'starter' | 'lite' | 'standard' | 'business';
  name: string;
  description: string;
  /** AI replies in one month. */
  replies: number;
  price_lkr: number;
  sort_order: number;
}

export const WA_AI_PLANS: WaAiPlanDef[] = [
  { slug: 'wa-ai-starter', key: 'starter', name: 'WhatsApp AI Starter', description: '500 AI replies a month for one WhatsApp number', replies: 500, price_lkr: 2500, sort_order: 300 },
  { slug: 'wa-ai-lite', key: 'lite', name: 'WhatsApp AI Lite', description: '1,500 AI replies a month for one WhatsApp number', replies: 1500, price_lkr: 5000, sort_order: 301 },
  { slug: 'wa-ai-standard', key: 'standard', name: 'WhatsApp AI Standard', description: '4,000 AI replies a month for one WhatsApp number', replies: 4000, price_lkr: 10000, sort_order: 302 },
  { slug: 'wa-ai-business', key: 'business', name: 'WhatsApp AI Business', description: '10,000 AI replies a month for one WhatsApp number', replies: 10000, price_lkr: 20000, sort_order: 303 },
];

/** Extra replies for one number, added to its current month. */
export const WA_AI_TOPUP = {
  slug: 'wa-ai-topup-1000', name: 'WhatsApp AI +1,000 replies', description: '1,000 more AI replies this month for one WhatsApp number',
  replies: 1000, price_lkr: 2500, sort_order: 304,
};

/**
 * Done-for-you setup: KadeHub connects the business's numbers and writes the assistant's notes. Includes the first
 * month of WA_AI_SETUP.plan_slug on up to `numbers` numbers; each month starts when that number goes live.
 */
export const WA_AI_SETUP = {
  slug: 'wa-ai-setup', name: 'WhatsApp AI setup', description: 'KadeHub sets up your WhatsApp AI, with the first month of AI Lite for up to two numbers',
  price_lkr: 35000, plan_slug: 'wa-ai-lite', numbers: 2, sort_order: 305,
};

/** A newly approved number can try the AI before buying: this many replies within this many days. 0 turns it off. */
export const WA_TRIAL = {
  days: envInt('WA_TRIAL_DAYS', 14),
  replies: envInt('WA_TRIAL_REPLIES', 300),
};

export type WaPackageKind = 'plan' | 'topup' | 'setup';

export function waPlanBySlug(slug: string | null | undefined): WaAiPlanDef | null {
  return WA_AI_PLANS.find(p => p.slug === slug) ?? null;
}

/** Which kind of WhatsApp AI package a slug is, or null for any other package. */
export function waPackageKind(slug: string | null | undefined): WaPackageKind | null {
  if (!slug) return null;
  if (slug === WA_AI_TOPUP.slug) return 'topup';
  if (slug === WA_AI_SETUP.slug) return 'setup';
  return waPlanBySlug(slug) ? 'plan' : null;
}

/** Every WhatsApp AI package, in the shape the package table is seeded with. */
export const WA_PACKAGE_SEEDS = [
  ...WA_AI_PLANS.map(p => ({ slug: p.slug, name: p.name, description: p.description, price_lkr: p.price_lkr, sort_order: p.sort_order })),
  { slug: WA_AI_TOPUP.slug, name: WA_AI_TOPUP.name, description: WA_AI_TOPUP.description, price_lkr: WA_AI_TOPUP.price_lkr, sort_order: WA_AI_TOPUP.sort_order },
  { slug: WA_AI_SETUP.slug, name: WA_AI_SETUP.name, description: WA_AI_SETUP.description, price_lkr: WA_AI_SETUP.price_lkr, sort_order: WA_AI_SETUP.sort_order },
];

function envInt(name: string, fallback: number) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? Math.trunc(v) : fallback;
}
