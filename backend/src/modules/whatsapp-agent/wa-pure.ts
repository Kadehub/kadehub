/**
 * Pure rules for the WhatsApp assistant (no framework, no database). Unit-tested in __tests__/pure.spec.ts.
 */
import { round2 } from '../cod/cod-analytics';

export interface CartLine { item_id: number; quantity: number }
export interface Delivery { name?: string; address?: string; city?: string; phone?: string; notes?: string }
export interface CatalogueItem {
  id: number; name: string; sku: string; category: string; selling_price: number; stock_quantity: number; image_url: string | null;
}
export interface PricedLine {
  item_id: number; name: string; sku: string; quantity: number; unit_price: number; line_total: number; in_stock: boolean; available: number;
}
export interface PricedCart { lines: PricedLine[]; missing_item_ids: number[]; subtotal: number; delivery_charge: number; total: number; stock_problems: string[] }

export const MAX_CART_LINES = 30;
export const MAX_LINE_QUANTITY = 100_000;

/** Merges a quantity into the cart (adds to an existing line). Quantity ≤ 0 on set removes the line. */
export function cartAdd(cart: CartLine[], itemId: number, quantity: number): CartLine[] {
  const q = Math.trunc(quantity);
  if (!(q > 0)) throw new Error('Quantity must be at least 1');
  const existing = cart.find(l => l.item_id === itemId);
  if (!existing && cart.length >= MAX_CART_LINES) throw new Error(`A cart can hold at most ${MAX_CART_LINES} different items`);
  const next = cart.map(l => (l.item_id === itemId ? { ...l, quantity: Math.min(MAX_LINE_QUANTITY, l.quantity + q) } : l));
  return existing ? next : [...next, { item_id: itemId, quantity: Math.min(MAX_LINE_QUANTITY, q) }];
}

export function cartSet(cart: CartLine[], itemId: number, quantity: number): CartLine[] {
  const q = Math.trunc(quantity);
  if (q <= 0) return cart.filter(l => l.item_id !== itemId);
  if (!cart.some(l => l.item_id === itemId)) return cartAdd(cart, itemId, q);
  return cart.map(l => (l.item_id === itemId ? { ...l, quantity: Math.min(MAX_LINE_QUANTITY, q) } : l));
}

/**
 * Prices every line from the live catalogue. The AI never supplies a price: unit_price is always the item's
 * selling_price now. Items deleted since they were added are reported in missing_item_ids and left out.
 */
export function priceCart(cart: CartLine[], items: Map<number, CatalogueItem>, deliveryCharge: number): PricedCart {
  const lines: PricedLine[] = [];
  const missing: number[] = [];
  const stockProblems: string[] = [];
  for (const l of cart) {
    const item = items.get(l.item_id);
    if (!item) { missing.push(l.item_id); continue; }
    const unit = round2(Number(item.selling_price) || 0);
    const available = Math.max(0, Math.trunc(Number(item.stock_quantity) || 0));
    if (l.quantity > available) stockProblems.push(`${item.name}: ${available} in stock, ${l.quantity} wanted`);
    lines.push({
      item_id: item.id, name: item.name, sku: item.sku, quantity: l.quantity, unit_price: unit,
      line_total: round2(unit * l.quantity), in_stock: available >= l.quantity, available,
    });
  }
  const subtotal = round2(lines.reduce((s, l) => s + l.line_total, 0));
  const delivery = lines.length ? round2(Math.max(0, Number(deliveryCharge) || 0)) : 0;
  return { lines, missing_item_ids: missing, subtotal, delivery_charge: delivery, total: round2(subtotal + delivery), stock_problems: stockProblems };
}

/** Which required delivery fields are still empty. */
export function deliveryMissing(d: Delivery): string[] {
  const missing: string[] = [];
  if (!d.name?.trim()) missing.push('name');
  if (!d.address?.trim()) missing.push('address');
  return missing;
}

/** Merges new delivery details over the saved ones; blank values never erase what was saved. */
export function mergeDelivery(saved: Delivery, update: Delivery): Delivery {
  const out: Delivery = { ...saved };
  for (const k of ['name', 'address', 'city', 'phone', 'notes'] as const) {
    const v = update[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, k === 'address' || k === 'notes' ? 300 : 100);
  }
  return out;
}

/**
 * The customer's WhatsApp number in the form COD orders store: a Sri Lankan 94XXXXXXXXX becomes 0XXXXXXXXX
 * (so phoneKey matching with hand-entered orders works); any other country keeps a leading +.
 */
export function customerPhoneFromWaId(waId: string): string {
  const d = String(waId ?? '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('94')) return `0${d.slice(2)}`;
  return d ? `+${d}` : '';
}

/** Month key (YYYY-MM) on the Colombo calendar; monthly AI budgets roll over on it. */
export function colomboMonth(now = new Date()): string {
  return new Date(now.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 7);
}

/** WhatsApp's free-form window: business messages are allowed within 24 hours of the customer's last message. */
export function within24h(lastInboundAt: Date | string | null | undefined, now = new Date()): boolean {
  if (!lastInboundAt) return false;
  return now.getTime() - new Date(lastInboundAt).getTime() < 24 * 3_600_000 - 60_000;
}

/**
 * Last tidy-up of an AI reply before a customer sees it: WhatsApp bold (*x*, not **x**), no markdown headings,
 * "-" bullets, no "sir/madam", no stray Cyrillic letters inside Sinhala words, at most one blank line between parts.
 */
export function tidyReply(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[ \t]*\*[ \t]+(?=\S)/gm, '- ')
    .replace(/[Ѐ-ӿ]+/g, '')
    .replace(/\s*\b(sir|Sir|SIR)\s*\/\s*(madam|Madam|MADAM)\b/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Sinhala or Tamil from the script; Latin text could be English or Singlish, so it is left undecided. */
export function scriptLanguage(text: string): 'si' | 'ta' | null {
  const si = (text.match(/[඀-෿]/g) ?? []).length;
  const ta = (text.match(/[஀-௿]/g) ?? []).length;
  if (!si && !ta) return null;
  return si >= ta ? 'si' : 'ta';
}

export interface StoredMessage {
  id: number; direction: 'in' | 'out'; author: string; kind: string; body: string | null; status: string;
}

/**
 * Stored messages → Claude's alternating user/assistant turns. Customer = user; our replies (AI, staff) = assistant.
 * Replies still waiting for approval or discarded never happened as far as the customer knows, so they are left out.
 * Consecutive same-role messages are joined, and the conversation starts with a user turn.
 */
export function historyToTurns(history: StoredMessage[]): { role: 'user' | 'assistant'; content: string }[] {
  const out: { role: 'user' | 'assistant'; parts: string[] }[] = [];
  for (const m of history) {
    if (m.author === 'system' || ['pending_approval', 'discarded', 'failed'].includes(m.status)) continue;
    const role = m.direction === 'in' ? 'user' : 'assistant';
    let text = (m.body ?? '').trim();
    if (m.direction === 'in' && m.kind !== 'text') text = `[sent ${m.kind === 'image' ? 'a photo' : `a ${m.kind}`}]${text ? ` ${text}` : ''}`;
    if (m.direction === 'out' && m.author === 'staff') text = `[Team member] ${text}`;
    if (m.direction === 'out' && m.kind === 'image') text = `[sent product photo] ${text}`;
    if (!text) continue;
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts.push(text);
    else out.push({ role, parts: [text] });
  }
  while (out.length && out[0].role === 'assistant') out.shift();
  return out.map(t => ({ role: t.role, content: t.parts.join('\n') }));
}

export const parseJsonSafe = <T>(v: unknown, fallback: T): T => {
  if (v == null || v === '') return fallback;
  if (typeof v !== 'string') return v as T;
  try { return JSON.parse(v) as T; } catch { return fallback; }
};

export const LANGUAGE_NAMES: Record<string, string> = { si: 'Sinhala', en: 'English', ta: 'Tamil' };
