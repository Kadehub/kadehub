import { createHmac } from 'crypto';
import {
  cartAdd, cartSet, customerPhoneFromWaId, deliveryMissing, historyToTurns, mergeDelivery, priceCart, scriptLanguage, tidyReply, within24h,
  CatalogueItem, StoredMessage,
} from '../wa-pure';
import { buildPayload, isMetaMediaUrl, parseWebhook, signatureValid } from '../wa-cloud-api';
import { confirmationText, draftMarker } from '../wa-orders.service';
import { stableSystemPrompt, dynamicContext } from '../wa-prompts';

const item = (id: number, price: number, stock: number, extra: Partial<CatalogueItem> = {}): CatalogueItem => ({
  id, name: `Item ${id}`, sku: `SKU${id}`, category: 'General', selling_price: price, stock_quantity: stock, image_url: null, ...extra,
});

describe('cart', () => {
  it('adds to an existing line and removes on set 0', () => {
    let cart = cartAdd([], 1, 2);
    cart = cartAdd(cart, 1, 3);
    cart = cartAdd(cart, 2, 1);
    expect(cart).toEqual([{ item_id: 1, quantity: 5 }, { item_id: 2, quantity: 1 }]);
    expect(cartSet(cart, 1, 0)).toEqual([{ item_id: 2, quantity: 1 }]);
    expect(cartSet(cart, 3, 4)).toEqual([...cart, { item_id: 3, quantity: 4 }]);
  });

  it('refuses a zero or negative quantity on add', () => {
    expect(() => cartAdd([], 1, 0)).toThrow();
    expect(() => cartAdd([], 1, -2)).toThrow();
  });

  it('prices from the catalogue only, adds delivery once, reports stock and removed items', () => {
    const items = new Map([[1, item(1, 70, 100)], [2, item(2, 1250.5, 1)]]);
    const p = priceCart([{ item_id: 1, quantity: 10 }, { item_id: 2, quantity: 2 }, { item_id: 9, quantity: 1 }], items, 350);
    expect(p.lines.map(l => l.line_total)).toEqual([700, 2501]);
    expect(p.subtotal).toBe(3201);
    expect(p.total).toBe(3551);
    expect(p.missing_item_ids).toEqual([9]);
    expect(p.stock_problems).toHaveLength(1);
    expect(p.lines[1].in_stock).toBe(false);
  });

  it('charges no delivery on an empty cart', () => {
    expect(priceCart([], new Map(), 350).total).toBe(0);
  });
});

describe('delivery details', () => {
  it('needs a name and an address', () => {
    expect(deliveryMissing({})).toEqual(['name', 'address']);
    expect(deliveryMissing({ name: 'Nimal', address: '12 Main St, Galle' })).toEqual([]);
  });

  it('never erases saved details with blanks', () => {
    expect(mergeDelivery({ name: 'Nimal', address: 'A' }, { name: '  ', address: 'B', city: null as any })).toEqual({ name: 'Nimal', address: 'B' });
  });
});

describe('phones and time', () => {
  it('stores Sri Lankan numbers in local form and others with +', () => {
    expect(customerPhoneFromWaId('94771234567')).toBe('0771234567');
    expect(customerPhoneFromWaId('447700900123')).toBe('+447700900123');
  });

  it('knows the 24-hour window', () => {
    const now = new Date('2026-12-16T12:00:00Z');
    expect(within24h(new Date('2026-12-16T00:00:00Z'), now)).toBe(true);
    expect(within24h(new Date('2026-12-15T11:00:00Z'), now)).toBe(false);
    expect(within24h(null, now)).toBe(false);
  });
});

describe('reply tidy-up and language', () => {
  it('turns markdown into WhatsApp formatting', () => {
    expect(tidyReply('## Price\n**Rs. 70** each\n\n\n\n* one\nHi sir/madam')).toBe('Price\n*Rs. 70* each\n\n- one\nHi');
  });

  it('detects Sinhala and Tamil script, leaves Latin undecided', () => {
    expect(scriptLanguage('පෑන් කීයද?')).toBe('si');
    expect(scriptLanguage('விலை என்ன?')).toBe('ta');
    expect(scriptLanguage('pen kiyada')).toBeNull();
  });
});

describe('history', () => {
  const m = (id: number, direction: 'in' | 'out', author: string, body: string, status = 'sent', kind = 'text'): StoredMessage => ({ id, direction, author, kind, body, status });

  it('skips unsent replies, starts with the customer and joins same-role turns', () => {
    const turns = historyToTurns([
      m(1, 'out', 'staff', 'Hello from us'),
      m(2, 'in', 'customer', 'Hi', 'received'),
      m(3, 'in', 'customer', 'Price?', 'received'),
      m(4, 'out', 'ai', 'draft', 'pending_approval'),
      m(5, 'out', 'ai', 'Rs. 70'),
      m(6, 'out', 'staff', 'Also in blue'),
      m(7, 'in', 'customer', '', 'received', 'image'),
    ]);
    expect(turns).toEqual([
      { role: 'user', content: 'Hi\nPrice?' },
      { role: 'assistant', content: 'Rs. 70\n[Team member] Also in blue' },
      { role: 'user', content: '[sent a photo]' },
    ]);
  });
});

describe('webhook', () => {
  const body = {
    object: 'whatsapp_business_account',
    entry: [{
      changes: [{
        field: 'messages',
        value: {
          metadata: { phone_number_id: '111' },
          contacts: [{ wa_id: '94771234567', profile: { name: 'Nimal' } }],
          messages: [
            { id: 'wamid.1', from: '94771234567', timestamp: '1765886400', type: 'text', text: { body: 'pen kiyada?' } },
            { id: 'wamid.2', from: '94771234567', timestamp: '1765886401', type: 'image', image: { id: 'media-9', mime_type: 'image/jpeg', caption: 'this one' } },
            { id: 'wamid.3', from: '94771234567', timestamp: '1765886402', type: 'interactive', interactive: { button_reply: { title: 'Yes' } } },
          ],
          statuses: [{ id: 'wamid.out', status: 'delivered' }],
        },
      }],
    }],
  };

  it('parses texts, photos, button replies and statuses', () => {
    const [c] = parseWebhook(body);
    expect(c.phoneNumberId).toBe('111');
    expect(c.messages.map(x => [x.kind, x.text, x.mediaId])).toEqual([['text', 'pen kiyada?', null], ['image', 'this one', 'media-9'], ['text', 'Yes', null]]);
    expect(c.messages[0].profileName).toBe('Nimal');
    expect(c.statuses).toEqual([{ id: 'wamid.out', status: 'delivered', error: null }]);
  });

  it('ignores anything that is not a WhatsApp business payload', () => {
    expect(parseWebhook({ object: 'page', entry: [] })).toEqual([]);
    expect(parseWebhook(null)).toEqual([]);
  });

  it('accepts only the exact signature of the raw body', () => {
    const raw = Buffer.from(JSON.stringify(body));
    const sig = `sha256=${createHmac('sha256', 'app-secret').update(raw).digest('hex')}`;
    expect(signatureValid(raw, sig, 'app-secret')).toBe(true);
    expect(signatureValid(raw, sig, 'other-secret')).toBe(false);
    expect(signatureValid(Buffer.from(`${raw} `), sig, 'app-secret')).toBe(false);
    expect(signatureValid(raw, undefined, 'app-secret')).toBe(false);
    expect(signatureValid(raw, sig, undefined)).toBe(false);
  });

  it('builds send payloads and trusts only Meta media hosts', () => {
    expect(buildPayload('+94 77 123 4567', { kind: 'text', body: 'Hi' })).toMatchObject({ to: '94771234567', type: 'text', text: { body: 'Hi' } });
    expect(buildPayload('94771234567', { kind: 'image', link: 'https://x/y.jpg', caption: 'c' })).toMatchObject({ type: 'image', image: { link: 'https://x/y.jpg', caption: 'c' } });
    expect(isMetaMediaUrl('https://lookaside.fbsbx.com.evil.com/x')).toBe(false);
    expect(isMetaMediaUrl('https://scontent.whatsapp.net/v/x')).toBe(true);
  });
});

describe('orders and prompts', () => {
  it('confirms in the customer\'s language', () => {
    expect(confirmationText('si', 'INV-2026-0001', 1050)).toContain('Rs. 1,050');
    expect(confirmationText('en', 'INV-2026-0001', 1050)).toContain('INV-2026-0001');
    expect(draftMarker(12)).toBe('[WA-ORDER:12]');
  });

  it('keeps per-chat details out of the cached prompt', () => {
    const stable = stableSystemPrompt({
      name: 'Pen Shop', business_type: 'general', city: 'Panadura', tagline: '', phone: '', delivery_charge: 350,
      business_notes: 'Exchange within 24 hours.', ai_instructions: 'Be kind.', languages: ['si', 'en'], first_language: 'si',
    });
    expect(stable).toContain('Pen Shop');
    expect(stable).toContain('Rs. 350');
    expect(stable).toContain('Sinhala, English');
    expect(stable).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    const dynamic = dynamicContext({
      now: new Date(), customerName: null, profileName: 'Nimal', waNumber: '94771234567', memory: {}, summary: null, cart: null,
      delivery: {}, openDraft: null, firstReply: true, firstLanguage: 'si', languages: ['si'],
    });
    expect(dynamic).toContain('+94771234567');
    expect(dynamic).toContain('first reply');
  });
  it('gives a class number its own rules and facts, without the shop\'s', () => {
    const stable = stableSystemPrompt({
      assistant_type: 'enquiries', name: 'Bright Classes', business_type: 'general', city: '', tagline: '', phone: '', delivery_charge: 350,
      business_notes: 'Grade 10 maths, Saturdays 8-12. Fee Rs. 2,500.', ai_instructions: '', languages: ['si', 'en'], first_language: 'si',
    });
    expect(stable).toContain('Bright Classes');
    expect(stable).toContain('Saturdays 8-12');
    expect(stable).toContain('save_enquiry');
    expect(stable).not.toMatch(/Cash on Delivery|Delivery charge: Rs|submit_order|search_products/);
    // Without notes it must not make classes up
    const empty = stableSystemPrompt({
      assistant_type: 'enquiries', name: 'Bright Classes', business_type: 'general', city: '', tagline: '', phone: '', delivery_charge: 0,
      business_notes: '', ai_instructions: '', languages: ['en'], first_language: 'en',
    });
    expect(empty).toMatch(/escalate every question/);
    const dynamic = dynamicContext({
      assistantType: 'enquiries', now: new Date(), customerName: null, profileName: null, waNumber: '94771234567', memory: { Student: 'Kavindu' },
      summary: null, cart: null, delivery: {}, openDraft: null, firstReply: false, firstLanguage: 'si', languages: ['si'],
    });
    expect(dynamic).toContain('Student: Kavindu');
    expect(dynamic).not.toMatch(/Cart|Delivery details/);
  });
});
