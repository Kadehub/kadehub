import Anthropic from '@anthropic-ai/sdk';
import {
  CartLine, CatalogueItem, Delivery, PricedCart, cartAdd, cartSet, deliveryMissing, mergeDelivery, priceCart,
} from './wa-pure';
import { Outbound } from './wa-cloud-api';

/**
 * Everything the customer-facing AI can do. No tool takes a price, approves an order, changes stock or reads costs:
 * the cart holds only item ids and quantities and is re-priced from the live catalogue every time, and submit_order
 * only creates a draft a staff member must approve. __tests__/agent.spec.ts fails if a tool like that appears.
 *
 * A shop number gets SHOP_TOOLS. A class or enquiries number gets ENQUIRY_TOOLS: no catalogue, cart or orders, only
 * saving the enquiry for the team, remembering the customer and handing over to a person.
 */

type ToolDef = Anthropic.Beta.Messages.BetaTool;

const obj = (properties: Record<string, unknown>, required: string[]): ToolDef['input_schema'] => ({
  type: 'object', properties, required, additionalProperties: false,
} as ToolDef['input_schema']);
const nullableString = (description: string) => ({ type: ['string', 'null'], description });

export const WA_TOOLS: ToolDef[] = [
  {
    name: 'search_products',
    description: 'Search the shop catalogue by name, SKU or category words (any language the customer used, but English words match best). Returns up to 8 items with price and whether they are in stock. Use it before naming any product or price.',
    strict: true,
    input_schema: obj({ query: { type: 'string', description: 'Words to search for. Empty string lists the first items.' } }, ['query']),
  },
  {
    name: 'get_product',
    description: 'Details of one catalogue item by its item id: name, SKU, category, price, stock and whether it has a photo.',
    strict: true,
    input_schema: obj({ item_id: { type: 'integer' } }, ['item_id']),
  },
  {
    name: 'send_product_photo',
    description: "Sends the item's catalogue photo to the customer (after your text reply). Use when they ask to see it, or a photo clearly helps them choose. At most 3 photos per reply.",
    strict: true,
    input_schema: obj({ item_id: { type: 'integer' }, caption: nullableString('Short caption in the customer\'s language, or null') }, ['item_id', 'caption']),
  },
  {
    name: 'cart_add',
    description: 'Adds a quantity of an item to the cart (added to what is already there). Returns the cart priced from the catalogue.',
    strict: true,
    input_schema: obj({ item_id: { type: 'integer' }, quantity: { type: 'integer', description: 'At least 1' } }, ['item_id', 'quantity']),
  },
  {
    name: 'cart_set_quantity',
    description: 'Sets the quantity of an item in the cart; 0 removes it. Returns the priced cart.',
    strict: true,
    input_schema: obj({ item_id: { type: 'integer' }, quantity: { type: 'integer' } }, ['item_id', 'quantity']),
  },
  {
    name: 'cart_view',
    description: 'The current cart, priced from the live catalogue, with the delivery charge and the total.',
    strict: true,
    input_schema: obj({}, []),
  },
  {
    name: 'cart_clear',
    description: 'Empties the cart.',
    strict: true,
    input_schema: obj({}, []),
  },
  {
    name: 'set_delivery_details',
    description: 'Saves the delivery details the customer gave, in English letters. Null leaves a field unchanged. The courier uses the WhatsApp number unless the customer gives another phone.',
    strict: true,
    input_schema: obj({
      name: nullableString('Customer name'),
      address: nullableString('Full address including the town'),
      city: nullableString('Town or city, taken from the address'),
      phone: nullableString('Only if the customer gave a different phone number'),
      notes: nullableString('Delivery instructions, translated to English'),
    }, ['name', 'address', 'city', 'phone', 'notes']),
  },
  {
    name: 'submit_order',
    description: 'Sends the cart and delivery details to the shop as an order request for a team member to approve (Cash on Delivery). Replaces this customer\'s earlier request that is still waiting. Call it as soon as the cart and the name and address are complete.',
    strict: true,
    input_schema: obj({}, []),
  },
  {
    name: 'check_order_status',
    description: "This customer's own recent orders (matched on their WhatsApp number): invoice number, status, total and tracking number.",
    strict: true,
    input_schema: obj({}, []),
  },
  {
    name: 'remember_customer',
    description: 'Remembers a fact about this customer for later chats (their name, what they usually buy, sizes, preferences).',
    strict: true,
    input_schema: obj({
      name: nullableString('The customer\'s name, or null'),
      fact_key: nullableString('Short label for the fact, e.g. "usual size", or null'),
      fact_value: nullableString('The fact, or null'),
    }, ['name', 'fact_key', 'fact_value']),
  },
  {
    name: 'save_enquiry',
    description: 'Saves what the person told you about joining a class or service, in English letters, for the team to follow up. Null leaves a field unchanged. Call it as soon as any detail arrives. It does not enrol anyone or reserve a seat.',
    strict: true,
    input_schema: obj({
      student_name: nullableString('Name of the student (or the person the enquiry is for)'),
      grade: nullableString('Grade, age, level or exam year'),
      class_wanted: nullableString('The class, subject, course or service they want'),
      contact_phone: nullableString('Only if they gave a phone number other than this WhatsApp number'),
      notes: nullableString('Anything else the team should know (preferred day or time, questions), in English'),
    }, ['student_name', 'grade', 'class_wanted', 'contact_phone', 'notes']),
  },
  {
    name: 'escalate_to_human',
    description: 'Hands this chat to a team member and stops the AI replying in it. Use for complaints, refunds, returns, special prices, a request for a person, or anything you cannot answer from the tools and business facts.',
    strict: true,
    input_schema: obj({ reason: { type: 'string', description: 'One line for the team: what the customer needs' } }, ['reason']),
  },
];

const ENQUIRY_ONLY = new Set(['save_enquiry']);
const ENQUIRY_NAMES = new Set(['save_enquiry', 'remember_customer', 'escalate_to_human']);
/** A shop number's assistant: catalogue, cart, COD order requests. */
export const SHOP_TOOLS = WA_TOOLS.filter(t => !ENQUIRY_ONLY.has(t.name));
/** A class or enquiries number's assistant: answers from the business facts and collects enquiries. */
export const ENQUIRY_TOOLS = WA_TOOLS.filter(t => ENQUIRY_NAMES.has(t.name));
export const toolsFor = (type: 'shop' | 'enquiries') => (type === 'enquiries' ? ENQUIRY_TOOLS : SHOP_TOOLS);

/** The fields of an enquiry, as they are saved on the chat (the team reads them in the inbox). */
export const ENQUIRY_FIELDS: Array<[input: string, label: string]> = [
  ['student_name', 'Student'], ['grade', 'Grade / level'], ['class_wanted', 'Class wanted'], ['contact_phone', 'Contact phone'], ['notes', 'Enquiry notes'],
];

export interface ToolContext {
  tenantId: number;
  waId: string;
  deliveryCharge: number;
  cart: CartLine[];
  delivery: Delivery;
  customerName: string | null;
  memory: Record<string, string>;
  /** Changes to persist after the turn. */
  dirty: { cart?: boolean; delivery?: boolean; memory?: boolean; customerName?: boolean };
  outbox: Outbound[];
  escalation: { reason: string } | null;
  submitted: { draftId: number; total: number } | null;
  /** Set when save_enquiry saved something this turn: one line for the team. */
  enquiry?: { summary: string } | null;
  /** The tools this assistant was given; any other name is refused. Unset allows the shop tools. */
  allowed?: ReadonlySet<string>;
  catalogue(): Promise<CatalogueItem[]>;
  /** Creates or replaces this chat's open order draft; returns its id. */
  submitOrder(priced: PricedCart, delivery: Delivery): Promise<number>;
  ordersForCustomer(): Promise<any[]>;
}

export interface ToolResult { content: string; isError?: boolean }

const ok = (v: unknown): ToolResult => ({ content: JSON.stringify(v) });
const err = (message: string): ToolResult => ({ content: JSON.stringify({ error: message }), isError: true });

const MAX_PHOTOS = 3;

/** Word-overlap search over name, SKU and category; exact SKU first. Pure apart from its input. */
export function searchCatalogue(items: CatalogueItem[], query: string, limit = 8): CatalogueItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items.slice(0, limit);
  const words = q.split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 2 || /\d/.test(w));
  const scored = items.map(item => {
    const name = item.name.toLowerCase();
    const sku = item.sku.toLowerCase();
    const cat = (item.category ?? '').toLowerCase();
    let score = sku === q ? 100 : 0;
    if (name.includes(q)) score += 20;
    for (const w of words) {
      if (name.includes(w)) score += 5;
      if (sku.includes(w)) score += 4;
      if (cat.includes(w)) score += 2;
    }
    return { item, score };
  });
  return scored.filter(s => s.score > 0).sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name)).slice(0, limit).map(s => s.item);
}

const publicItem = (i: CatalogueItem) => ({
  item_id: i.id, name: i.name, sku: i.sku, category: i.category, price: i.selling_price,
  in_stock: i.stock_quantity > 0, has_photo: !!i.image_url,
});

const cartView = (p: PricedCart) => ({
  lines: p.lines.map(l => ({ item_id: l.item_id, name: l.name, quantity: l.quantity, unit_price: l.unit_price, line_total: l.line_total, in_stock: l.in_stock })),
  subtotal: p.subtotal, delivery_charge: p.delivery_charge, total: p.total,
  ...(p.stock_problems.length ? { not_enough_stock: p.stock_problems } : {}),
  ...(p.missing_item_ids.length ? { removed_items: 'Some items are no longer sold and were removed from the cart.' } : {}),
});

export async function executeTool(name: string, input: any, ctx: ToolContext): Promise<ToolResult> {
  const allowed = ctx.allowed ?? new Set(SHOP_TOOLS.map(t => t.name));
  if (!allowed.has(name)) return err(`Unknown tool ${name}`);
  try {
    const items = await ctx.catalogue();
    const byId = new Map(items.map(i => [i.id, i]));
    const priced = () => {
      const p = priceCart(ctx.cart, byId, ctx.deliveryCharge);
      if (p.missing_item_ids.length) {
        ctx.cart = ctx.cart.filter(l => !p.missing_item_ids.includes(l.item_id));
        ctx.dirty.cart = true;
      }
      return p;
    };
    const requireItem = (id: unknown) => {
      const item = byId.get(Number(id));
      if (!item) throw new Error(`No item with id ${id}. Use search_products to find the right id.`);
      return item;
    };

    switch (name) {
      case 'search_products': {
        const found = searchCatalogue(items, String(input?.query ?? ''));
        return ok(found.length ? { items: found.map(publicItem) } : { items: [], note: 'Nothing matched. Try other words once, then offer a team check.' });
      }
      case 'get_product':
        return ok(publicItem(requireItem(input?.item_id)));
      case 'send_product_photo': {
        const item = requireItem(input?.item_id);
        if (!item.image_url) return err('This item has no photo.');
        if (ctx.outbox.filter(o => o.kind === 'image').length >= MAX_PHOTOS) return err(`At most ${MAX_PHOTOS} photos per reply.`);
        ctx.outbox.push({ kind: 'image', link: item.image_url, caption: (input?.caption || item.name).slice(0, 300) });
        return ok({ queued: true, note: 'The photo is sent after your text reply.' });
      }
      case 'cart_add': {
        const item = requireItem(input?.item_id);
        ctx.cart = cartAdd(ctx.cart, item.id, Number(input?.quantity));
        ctx.dirty.cart = true;
        return ok(cartView(priced()));
      }
      case 'cart_set_quantity': {
        const id = Number(input?.item_id);
        if (Number(input?.quantity) > 0) requireItem(id);
        ctx.cart = cartSet(ctx.cart, id, Number(input?.quantity));
        ctx.dirty.cart = true;
        return ok(cartView(priced()));
      }
      case 'cart_view':
        return ok(cartView(priced()));
      case 'cart_clear':
        ctx.cart = [];
        ctx.dirty.cart = true;
        return ok({ lines: [], total: 0 });
      case 'set_delivery_details': {
        ctx.delivery = mergeDelivery(ctx.delivery, input ?? {});
        ctx.dirty.delivery = true;
        if (ctx.delivery.name && !ctx.customerName) { ctx.customerName = ctx.delivery.name; ctx.dirty.customerName = true; }
        return ok({ saved: ctx.delivery, still_missing: deliveryMissing(ctx.delivery) });
      }
      case 'submit_order': {
        const p = priced();
        if (!p.lines.length) return err('The cart is empty. Add the items first.');
        const missing = deliveryMissing(ctx.delivery);
        if (missing.length) return err(`Delivery details missing: ${missing.join(', ')}. Ask the customer for just those.`);
        if (p.lines.some(l => l.unit_price <= 0)) return err('An item has no price in the catalogue. Escalate to a team member.');
        const draftId = await ctx.submitOrder(p, ctx.delivery);
        ctx.submitted = { draftId, total: p.total };
        return ok({
          submitted: true, order_request: draftId, total: p.total, payment: 'Cash on Delivery',
          ...(p.stock_problems.length ? { note: 'Some items are short of stock; the team will check before approving. Mention it gently.' } : {}),
          tell_customer: 'The shop will confirm the order shortly. Do not say it is confirmed yet.',
        });
      }
      case 'check_order_status': {
        const orders = await ctx.ordersForCustomer();
        if (!orders.length) return ok({ orders: [], note: 'No orders found for this WhatsApp number. If they ordered from another number, escalate.' });
        return ok({
          orders: orders.map((o: any) => ({
            invoice: o.invoice_number, status: o.status, total: Number(o.total_amount),
            tracking_number: o.tracking_number ?? null, ordered_on: new Date(o.created_at).toISOString().slice(0, 10),
          })),
        });
      }
      case 'remember_customer': {
        if (input?.name) { ctx.customerName = String(input.name).slice(0, 200); ctx.dirty.customerName = true; }
        if (input?.fact_key && input?.fact_value) {
          const keys = Object.keys(ctx.memory);
          if (keys.length >= 20 && !(input.fact_key in ctx.memory)) delete ctx.memory[keys[0]];
          ctx.memory[String(input.fact_key).slice(0, 40)] = String(input.fact_value).slice(0, 200);
          ctx.dirty.memory = true;
        }
        return ok({ saved: true });
      }
      case 'save_enquiry': {
        const saved: Record<string, string> = {};
        for (const [field, label] of ENQUIRY_FIELDS) {
          const v = input?.[field];
          if (typeof v === 'string' && v.trim()) {
            ctx.memory[label] = v.trim().slice(0, 200);
            saved[field] = ctx.memory[label];
          }
        }
        if (!Object.keys(saved).length) return err('Nothing to save: give at least one detail.');
        ctx.dirty.memory = true;
        const value = (f: string) => ctx.memory[ENQUIRY_FIELDS.find(([k]) => k === f)![1]];
        const missing = ['student_name', 'grade', 'class_wanted'].filter(f => !value(f));
        const parts = [value('student_name'), value('grade'), value('class_wanted')].filter(Boolean);
        ctx.enquiry = { summary: `New class enquiry: ${parts.join(', ') || 'details saved'}. Please contact them to confirm.`.slice(0, 450) };
        return ok({
          saved: true, still_missing: missing.map(f => f.replace('_', ' ')),
          tell_customer: 'The team will contact them to confirm. Do not say they are enrolled or a seat is reserved.',
        });
      }
      case 'escalate_to_human':
        ctx.escalation = { reason: String(input?.reason ?? 'The AI asked for help').slice(0, 450) };
        return ok({ escalated: true, note: 'A team member will take over. Send only a short "team will reply soon" message.' });
      default:
        return err(`Unknown tool ${name}`);
    }
  } catch (e: any) {
    return err(String(e?.message ?? e));
  }
}
