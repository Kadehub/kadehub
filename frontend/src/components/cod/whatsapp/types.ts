/** Shapes returned by /api/cod/whatsapp/* (backend/src/modules/whatsapp-agent). */

/** KadeHub approves every number before it goes live: none → pending → approved | rejected; approved → suspended. */
export type WaApprovalStatus = 'none' | 'pending' | 'approved' | 'rejected' | 'suspended';
export interface WaApproval { status: WaApprovalStatus; note: string | null; submitted_at: string | null; reviewed_at: string | null }

/** shop: takes COD orders from the catalogue. enquiries: a class or service; answers questions and collects joining details. */
export type WaAssistantType = 'shop' | 'enquiries';

/** One of the business's WhatsApp numbers; each has its own assistant, settings, budget and approval. */
export interface WaNumber {
  id: number;
  /** The business name on this number; null uses the COD business name. */
  label: string | null;
  assistant_type: WaAssistantType;
  display_phone: string | null;
  verified_name: string | null;
  connected: boolean;
  approval: WaApproval;
  ai_enabled: boolean;
  reply_mode: 'approve' | 'auto';
  last_error: string | null;
  /** The AI package running now; null means the AI does not reply. */
  ai_package: { name: string; source: WaPeriodSource; used: number; limit: number; ends_at: string } | null;
}

/** Where a package period came from: trial (free on approval), purchase, setup (the done-for-you setup month), admin, topup. */
export type WaPeriodSource = 'trial' | 'purchase' | 'setup' | 'admin' | 'topup';

/** One number's AI package for a stretch of time (normally a month). One AI reply = one answer the assistant writes. */
export interface WaPeriod {
  id: number;
  plan_slug: string;
  name: string;
  source: WaPeriodSource;
  replies: number;
  extra: number;
  used: number;
  limit: number;
  left: number;
  starts_at: string;
  ends_at: string;
}

/** A package the checkout sells; package_id is null when it isn't set up on the server yet. */
interface WaOffer { slug: string; package_id: number | null; price_lkr: number }
export interface WaPlanOffer extends WaOffer { key: 'starter' | 'lite' | 'standard' | 'business'; name: string; replies: number }

export interface WaAiPackageState {
  current: WaPeriod | null;
  /** Paid for and starting later (renewals bought early). */
  upcoming: WaPeriod[];
  trial_used: boolean;
  /** Setup months paid for that start when the next number goes live. */
  setup_months_waiting: number;
  offers: {
    plans: WaPlanOffer[];
    topup: WaOffer & { replies: number };
    setup: WaOffer & { numbers: number; plan_slug: string };
    trial: { days: number; replies: number };
  };
}

/** Why a live number's AI isn't answering because of its package: none running, or every reply used. */
export function aiPackagePaused(n: Pick<WaNumber, 'connected' | 'ai_enabled' | 'ai_package'> | undefined): 'none' | 'out' | null {
  if (!n?.connected || !n.ai_enabled) return null;
  if (!n.ai_package) return 'none';
  return n.ai_package.used >= n.ai_package.limit ? 'out' : null;
}

/** What to call a number in lists: its label, then Meta's name, then the phone. */
export function numberName(n: Pick<WaNumber, 'label' | 'verified_name' | 'display_phone'> | undefined, fallback: string): string {
  return n?.label || n?.verified_name || n?.display_phone || fallback;
}

export interface WaOverview {
  /** Approved by KadeHub and connected: messages are received and sent. */
  connected: boolean;
  approval: WaApproval;
  display_phone: string | null;
  verified_name: string | null;
  last_error: string | null;
  ai_enabled: boolean;
  reply_mode: 'approve' | 'auto';
  ai_available: boolean;
  counts: { attention: number; pending_replies: number; pending_orders: number; unread: number };
  /** Oldest first. The fields above describe the most advanced one (live first). */
  numbers: WaNumber[];
  max_numbers: number;
}

export interface WaChatSummary {
  id: number;
  account_id: number;
  wa_id: string;
  name: string | null;
  handler: 'ai' | 'human';
  last_message_at: string | null;
  preview: string | null;
  unread: number;
  needs_attention: boolean;
  attention_reason: string | null;
  pending_replies: number;
  can_reply: boolean;
}

export type WaMessageStatus = 'received' | 'pending_approval' | 'queued' | 'sent' | 'delivered' | 'read' | 'failed' | 'discarded';

export interface WaMessage {
  id: number;
  direction: 'in' | 'out';
  author: 'customer' | 'ai' | 'staff' | 'system';
  kind: string;
  body: string | null;
  media_url: string | null;
  status: WaMessageStatus;
  error: string | null;
  created_at: string;
}

export interface WaDelivery { name?: string; address?: string; city?: string; phone?: string; notes?: string }

export interface WaChatDetail {
  id: number;
  account_id: number;
  assistant_type: WaAssistantType;
  wa_id: string;
  name: string | null;
  profile_name: string | null;
  handler: 'ai' | 'human';
  needs_attention: boolean;
  attention_reason: string | null;
  cart: { item_id: number; quantity: number }[];
  delivery: WaDelivery;
  memory: Record<string, string>;
  can_reply: boolean;
  open_order_request: { id: number; total: number } | null;
  messages: WaMessage[];
}

export interface WaOrderRequest {
  id: number;
  chat_id: number;
  status: 'awaiting_staff' | 'creating' | 'failed' | 'order_created' | 'rejected';
  customer: { wa_id: string; name: string | null };
  lines: { item_id: number; name: string; sku: string; quantity: number; unit_price: number; line_total: number }[];
  delivery: WaDelivery;
  subtotal: number;
  delivery_charge: number;
  total: number;
  cod_order_id: number | null;
  invoice_number: string | null;
  reject_reason: string | null;
  failure_reason: string | null;
  created_at: string;
  decided_at: string | null;
}

export interface WaSettingsView {
  /** default_label: the COD business name, used when label is empty. */
  number: { id: number; label: string | null; assistant_type: WaAssistantType; default_label: string };
  connection: {
    connected: boolean;
    approval: WaApproval;
    phone_number_id: string | null;
    waba_id: string | null;
    display_phone: string | null;
    verified_name: string | null;
    has_token: boolean;
    has_app_secret: boolean;
    connected_at: string | null;
    last_error: string | null;
    webhook_url: string;
    verify_token: string;
  };
  ai: {
    ai_enabled: boolean;
    reply_mode: 'approve' | 'auto';
    business_notes: string;
    ai_instructions: string;
    languages: string[];
    first_language: string;
    delivery_charge: number;
  };
  /** budget_usd is set by KadeHub (super admin), not the owner. */
  usage: { month: string; cost_usd: number; budget_usd: number; ai_replies_sent: number };
  ai_available: boolean;
  ai_package: WaAiPackageState;
}

/** "+94 77 123 4567" from a wa_id. */
export function formatWaNumber(waId: string): string {
  const d = waId.replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('94')) return `+94 ${d.slice(2, 4)} ${d.slice(4, 7)} ${d.slice(7)}`;
  return `+${d}`;
}
