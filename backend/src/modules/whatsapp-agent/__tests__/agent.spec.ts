import { ENQUIRY_TOOLS, SHOP_TOOLS, WA_TOOLS, ToolContext, executeTool, searchCatalogue } from '../wa-tools';
import { runTurn } from '../wa-agent';
import { CatalogueItem, StoredMessage } from '../wa-pure';
import type { AiGateway } from '../../email-agent/ai.service';

const catalogue: CatalogueItem[] = [
  { id: 1, name: 'Heat erasable pen black', sku: 'PEN-BLK', category: 'Pens', selling_price: 70, stock_quantity: 500, image_url: 'https://cdn.example/pen.jpg' },
  { id: 2, name: 'Heat erasable pen white', sku: 'PEN-WHT', category: 'Pens', selling_price: 70, stock_quantity: 3, image_url: null },
  { id: 3, name: 'Tailoring scissors', sku: 'SCI-01', category: 'Tools', selling_price: 1250, stock_quantity: 10, image_url: null },
];

function ctx(overrides: Partial<ToolContext> = {}): ToolContext & { drafts: any[] } {
  const drafts: any[] = [];
  return {
    tenantId: 7, waId: '94771234567', deliveryCharge: 350, cart: [], delivery: {}, customerName: null, memory: {},
    dirty: {}, outbox: [], escalation: null, submitted: null,
    catalogue: async () => catalogue,
    submitOrder: async (priced, delivery) => { drafts.push({ priced, delivery }); return 41; },
    ordersForCustomer: async () => [],
    drafts,
    ...overrides,
  };
}
const run = async (c: ToolContext, name: string, input: unknown = {}) => {
  const r = await executeTool(name, input, c);
  return { ...r, json: JSON.parse(r.content) };
};

describe('tool safety', () => {
  it('has no tool that approves, sets prices, changes stock or reads costs', () => {
    const names = WA_TOOLS.map(t => t.name);
    expect(names.filter(n => /approve|price|stock|discount|refund|cost|status_update|delete/.test(n) && n !== 'check_order_status')).toEqual([]);
    for (const t of WA_TOOLS) {
      const props = Object.keys((t.input_schema as any).properties ?? {});
      expect(props.filter(p => /price|total|amount|cost|discount/.test(p))).toEqual([]);
      expect((t as any).strict).toBe(true);
    }
  });

  it('never shows cost fields to the AI', async () => {
    const r = await run(ctx(), 'search_products', { query: 'pen' });
    expect(Object.keys(r.json.items[0]).sort()).toEqual(['category', 'has_photo', 'in_stock', 'item_id', 'name', 'price', 'sku']);
  });
});

describe('tools', () => {
  it('ranks an exact SKU first and matches words', () => {
    expect(searchCatalogue(catalogue, 'sci-01')[0].id).toBe(3);
    expect(searchCatalogue(catalogue, 'white pen')[0].id).toBe(2);
    expect(searchCatalogue(catalogue, 'nothing like this')).toEqual([]);
  });

  it('runs a whole order: cart, delivery, submit with server prices', async () => {
    const c = ctx();
    expect((await run(c, 'cart_add', { item_id: 99, quantity: 1 })).isError).toBe(true);
    const added = await run(c, 'cart_add', { item_id: 1, quantity: 10 });
    expect(added.json.total).toBe(1050);
    expect((await run(c, 'submit_order')).json.error).toMatch(/name, address/);
    await run(c, 'set_delivery_details', { name: 'Nimal Perera', address: '12 Galle Rd, Panadura', city: 'Panadura', phone: null, notes: null });
    const done = await run(c, 'submit_order');
    expect(done.json).toMatchObject({ submitted: true, order_request: 41, total: 1050 });
    expect(c.drafts[0].priced.lines[0]).toMatchObject({ item_id: 1, unit_price: 70, quantity: 10 });
    expect(c.customerName).toBe('Nimal Perera');
    expect(c.dirty).toMatchObject({ cart: true, delivery: true, customerName: true });
  });

  it('warns about short stock and removes deleted items', async () => {
    const c = ctx({ cart: [{ item_id: 2, quantity: 5 }, { item_id: 77, quantity: 1 }] });
    const v = await run(c, 'cart_view');
    expect(v.json.not_enough_stock).toHaveLength(1);
    expect(v.json.removed_items).toBeDefined();
    expect(c.cart).toEqual([{ item_id: 2, quantity: 5 }]);
  });

  it('queues at most three photos, only for items that have one', async () => {
    const c = ctx();
    expect((await run(c, 'send_product_photo', { item_id: 2, caption: null })).isError).toBe(true);
    for (let i = 0; i < 3; i++) await run(c, 'send_product_photo', { item_id: 1, caption: null });
    expect((await run(c, 'send_product_photo', { item_id: 1, caption: null })).isError).toBe(true);
    expect(c.outbox).toHaveLength(3);
  });

  it('escalates', async () => {
    const c = ctx();
    await run(c, 'escalate_to_human', { reason: 'Wants a refund' });
    expect(c.escalation).toEqual({ reason: 'Wants a refund' });
  });
});

describe('class and enquiries assistant', () => {
  const enquiryCtx = () => ctx({ allowed: new Set(ENQUIRY_TOOLS.map(t => t.name)), catalogue: async () => [] });

  it('gets no catalogue, cart or order tools, and the shop never gets save_enquiry', () => {
    expect(ENQUIRY_TOOLS.map(t => t.name).sort()).toEqual(['escalate_to_human', 'remember_customer', 'save_enquiry']);
    expect(SHOP_TOOLS.map(t => t.name)).not.toContain('save_enquiry');
    expect(SHOP_TOOLS.length + 1).toBe(WA_TOOLS.length);
  });

  it('refuses a tool it was not given, even if the model asks for it', async () => {
    const c = enquiryCtx();
    const r = await run(c, 'cart_add', { item_id: 1, quantity: 1 });
    expect(r.json.error).toMatch(/Unknown tool/);
    expect(c.cart).toEqual([]);
    expect((await run(ctx(), 'save_enquiry', { student_name: 'x', grade: null, class_wanted: null, contact_phone: null, notes: null })).isError).toBe(true);
  });

  it('saves an enquiry bit by bit on the chat and tells the team', async () => {
    const c = enquiryCtx();
    expect((await run(c, 'save_enquiry', { student_name: null, grade: ' ', class_wanted: null, contact_phone: null, notes: null })).isError).toBe(true);
    const first = await run(c, 'save_enquiry', { student_name: 'Kavindu Perera', grade: null, class_wanted: null, contact_phone: null, notes: null });
    expect(first.json.still_missing).toEqual(['grade', 'class wanted']);
    const second = await run(c, 'save_enquiry', { student_name: null, grade: 'Grade 10', class_wanted: 'Maths', contact_phone: null, notes: 'Saturday' });
    expect(second.json.still_missing).toEqual([]);
    expect(c.memory).toEqual({ Student: 'Kavindu Perera', 'Grade / level': 'Grade 10', 'Class wanted': 'Maths', 'Enquiry notes': 'Saturday' });
    expect(c.dirty.memory).toBe(true);
    expect(c.enquiry?.summary).toBe('New class enquiry: Kavindu Perera, Grade 10, Maths. Please contact them to confirm.');
    // Enrolling stays with the team
    expect(c.escalation).toBeNull();
    expect(c.submitted).toBeNull();
  });
});

describe('agent loop', () => {
  const pending: StoredMessage[] = [{ id: 10, direction: 'in', author: 'customer', kind: 'text', body: '10 black pens please', status: 'received' }];
  const usage = { input_tokens: 100, output_tokens: 20 };

  function gateway(responses: any[]): AiGateway & { requests: any[] } {
    const requests: any[] = [];
    return {
      requests,
      isConfigured: () => true,
      create: async (req: any) => { requests.push(JSON.parse(JSON.stringify(req))); return responses.shift(); },
    };
  }
  const base = (g: AiGateway, c: ToolContext) => ({
    gateway: g, model: 'claude-opus-5-5', effort: 'medium', stableSystem: 'RULES', dynamicSystem: 'CHAT', history: [], pending, media: [], ctx: c,
    record: async () => undefined,
  });

  it('offers only the tools it is given', async () => {
    const g = gateway([{ model: 'm', stop_reason: 'end_turn', usage, content: [{ type: 'text', text: 'Saturday 8-12 👍' }] }]);
    const c = ctx();
    await runTurn({ ...base(g, c), tools: ENQUIRY_TOOLS });
    expect(g.requests[0].tools.map((t: any) => t.name).sort()).toEqual(['escalate_to_human', 'remember_customer', 'save_enquiry']);
    expect([...c.allowed!].sort()).toEqual(['escalate_to_human', 'remember_customer', 'save_enquiry']);
  });

  it('runs tools, sends all results in one user turn, and returns the final text', async () => {
    const g = gateway([
      { model: 'claude-opus-5-5', stop_reason: 'tool_use', usage, content: [
        { type: 'tool_use', id: 't1', name: 'search_products', input: { query: 'black pen' } },
        { type: 'tool_use', id: 't2', name: 'cart_add', input: { item_id: 1, quantity: 10 } },
      ] },
      { model: 'claude-opus-5-5', stop_reason: 'end_turn', usage, content: [{ type: 'text', text: 'පෑන් 10ක් Rs. 1,050 යි 👍' }] },
    ]);
    const c = ctx();
    const r = await runTurn(base(g, c));
    expect(r.text).toBe('පෑන් 10ක් Rs. 1,050 යි 👍');
    expect(r.toolCalls.map(t => t.name)).toEqual(['search_products', 'cart_add']);
    const second = g.requests[1].messages;
    expect(second[second.length - 1].content.map((b: any) => b.type)).toEqual(['tool_result', 'tool_result']);
    expect(g.requests[0].system[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(g.requests[0].system[1].cache_control).toBeUndefined();
    expect(c.cart).toEqual([{ item_id: 1, quantity: 10 }]);
  });

  it('sends nothing and escalates on a refusal or a cut-off reply', async () => {
    for (const stop of ['refusal', 'max_tokens']) {
      const c = ctx();
      const r = await runTurn(base(gateway([{ model: 'm', stop_reason: stop, usage, content: [{ type: 'text', text: 'half a rep' }] }]), c));
      expect(r.text).toBe('');
      expect(c.escalation).not.toBeNull();
    }
  });

  it('stops after too many tool rounds and hands over', async () => {
    const loop = Array.from({ length: 20 }, (_, i) => ({
      model: 'm', stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: `t${i}`, name: 'cart_view', input: {} }],
    }));
    const c = ctx();
    const r = await runTurn(base(gateway(loop), c));
    expect(r.text).toBe('');
    expect(c.escalation?.reason).toMatch(/too many steps/);
  });
});
