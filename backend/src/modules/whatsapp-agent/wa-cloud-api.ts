/**
 * WhatsApp Cloud API (Meta Graph API) over plain fetch, plus the pure pieces the webhook needs:
 * signature check and payload parsing. Every send resolves to { ok, id } or { ok: false, error, retryable }
 * and never throws on an API error, so the job queue decides whether to retry.
 */
import { createHmac, timingSafeEqual } from 'crypto';

export const TEXT_LIMIT = 4096;
export const MAX_MEDIA_BYTES = 5 * 1024 * 1024;

export function graphBase(): string {
  return `https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION || 'v24.0'}`;
}

export interface SendResult { ok: boolean; id?: string; error?: string; retryable?: boolean }

export type Outbound =
  | { kind: 'text'; body: string }
  | { kind: 'image'; link: string; caption?: string };

/** Digits only: the form WhatsApp uses for wa_id and `to`. */
export const digits = (v: string | null | undefined) => String(v ?? '').replace(/\D/g, '');

/** Graph API body for one outbound message. Pure. */
export function buildPayload(to: string, msg: Outbound): Record<string, unknown> {
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to: digits(to) };
  if (msg.kind === 'text') return { ...base, type: 'text', text: { preview_url: true, body: msg.body.slice(0, TEXT_LIMIT) } };
  return { ...base, type: 'image', image: { link: msg.link, ...(msg.caption ? { caption: msg.caption.slice(0, 1024) } : {}) } };
}

/** X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(app secret, raw body). Constant-time compare. */
export function signatureValid(rawBody: Buffer | string | undefined, header: string | undefined, appSecret: string | undefined): boolean {
  if (!rawBody || !header || !appSecret || !header.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const given = Buffer.from(header.slice(7), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export interface InboundMessage {
  id: string;
  from: string;
  profileName: string | null;
  kind: 'text' | 'image' | 'audio' | 'video' | 'document' | 'sticker' | 'location' | 'other';
  text: string;
  mediaId: string | null;
  mime: string | null;
  timestamp: Date;
}
export interface StatusUpdate { id: string; status: string; error: string | null }
export interface ParsedChange { phoneNumberId: string; messages: InboundMessage[]; statuses: StatusUpdate[] }

const KINDS = new Set(['text', 'image', 'audio', 'video', 'document', 'sticker', 'location']);

/** Meta's webhook body → one entry per business number it mentions. Unknown shapes are skipped, never thrown. */
export function parseWebhook(body: any): ParsedChange[] {
  const out: ParsedChange[] = [];
  if (body?.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) return out;
  for (const entry of body.entry) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const v = change?.value;
      const phoneNumberId = String(v?.metadata?.phone_number_id ?? '');
      if (change?.field !== 'messages' || !phoneNumberId) continue;
      const names = new Map<string, string>();
      for (const c of Array.isArray(v.contacts) ? v.contacts : []) if (c?.wa_id) names.set(String(c.wa_id), String(c?.profile?.name ?? ''));
      const messages: InboundMessage[] = [];
      for (const m of Array.isArray(v.messages) ? v.messages : []) {
        if (!m?.id || !m?.from) continue;
        const type = String(m.type ?? 'other');
        const kind = (type === 'interactive' || type === 'button' ? 'text' : KINDS.has(type) ? type : 'other') as InboundMessage['kind'];
        const media = m[type] ?? {};
        const text =
          type === 'text' ? String(m.text?.body ?? '')
            : type === 'interactive' ? String(m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? '')
              : type === 'button' ? String(m.button?.text ?? '')
                : type === 'location' ? `[location] ${m.location?.name ?? ''} ${m.location?.address ?? ''} (${m.location?.latitude}, ${m.location?.longitude})`.trim()
                  : String(media.caption ?? media.filename ?? '');
        messages.push({
          id: String(m.id), from: digits(m.from), profileName: names.get(String(m.from)) || null, kind, text: text.slice(0, 8000),
          mediaId: ['image', 'audio', 'video', 'document', 'sticker'].includes(type) ? String(media.id ?? '') || null : null,
          mime: media.mime_type ? String(media.mime_type) : null,
          timestamp: m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date(),
        });
      }
      const statuses: StatusUpdate[] = (Array.isArray(v.statuses) ? v.statuses : [])
        .filter((s: any) => s?.id && s?.status)
        .map((s: any) => ({ id: String(s.id), status: String(s.status), error: s.errors?.[0] ? String(s.errors[0].title ?? s.errors[0].message ?? s.errors[0].code) : null }));
      out.push({ phoneNumberId, messages, statuses });
    }
  }
  return out;
}

/** The phone_number_id of the first change, used to pick the tenant before the signature check. */
export function firstPhoneNumberId(body: any): string | null {
  return parseWebhook(body)[0]?.phoneNumberId ?? null;
}

type FetchLike = typeof fetch;

export class CloudApi {
  constructor(private phoneNumberId: string, private token: string, private fetchImpl: FetchLike = fetch) {}

  private async call(path: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; json: any }> {
    const res = await this.fetchImpl(`${graphBase()}/${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${this.token}`, ...(init.body && typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}), ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(20_000),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json };
  }

  async send(to: string, msg: Outbound): Promise<SendResult> {
    try {
      const r = await this.call(`${this.phoneNumberId}/messages`, { method: 'POST', body: JSON.stringify(buildPayload(to, msg)) });
      if (r.ok) return { ok: true, id: r.json?.messages?.[0]?.id };
      const err = r.json?.error ?? {};
      return { ok: false, error: `${err.code ?? r.status}: ${err.error_data?.details ?? err.message ?? 'send failed'}`.slice(0, 500), retryable: r.status === 429 || r.status >= 500 };
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e).slice(0, 500), retryable: true };
    }
  }

  async markRead(messageId: string): Promise<void> {
    await this.call(`${this.phoneNumberId}/messages`, { method: 'POST', body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: messageId }) }).catch(() => undefined);
  }

  /** Inbound media by id: Graph gives a short-lived URL, then the bytes need the same token. Only Meta's CDN is fetched. */
  async downloadMedia(mediaId: string): Promise<{ bytes: Buffer; mime: string } | null> {
    try {
      const meta = await this.call(mediaId);
      const url = String(meta.json?.url ?? '');
      if (!meta.ok || !isMetaMediaUrl(url) || Number(meta.json?.file_size ?? 0) > MAX_MEDIA_BYTES) return null;
      const res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) return null;
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > MAX_MEDIA_BYTES) return null;
      return { bytes, mime: String(meta.json?.mime_type ?? res.headers.get('content-type') ?? 'application/octet-stream') };
    } catch {
      return null;
    }
  }

  /** The number's details; fails when the token can't see it. */
  async phoneInfo(): Promise<{ ok: boolean; display_phone?: string; verified_name?: string; error?: string }> {
    try {
      const r = await this.call(`${this.phoneNumberId}?fields=display_phone_number,verified_name,status`);
      if (!r.ok) return { ok: false, error: r.json?.error?.message ?? `HTTP ${r.status}` };
      return { ok: true, display_phone: r.json.display_phone_number, verified_name: r.json.verified_name };
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e) };
    }
  }

  /** Checks the number belongs to the WABA (reads only; nothing is subscribed). */
  async numberInWaba(wabaId: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const list = await this.call(`${wabaId}/phone_numbers?fields=id`);
      if (!list.ok) return { ok: false, error: list.json?.error?.message ?? `HTTP ${list.status}` };
      if (!(list.json?.data ?? []).some((p: any) => String(p.id) === this.phoneNumberId)) {
        return { ok: false, error: 'This phone number ID does not belong to that WhatsApp Business Account ID.' };
      }
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e) };
    }
  }

  /** Checks the number belongs to the WABA, then subscribes the seller's app to its webhooks. */
  async subscribe(wabaId: string): Promise<{ ok: boolean; error?: string }> {
    const owns = await this.numberInWaba(wabaId);
    if (!owns.ok) return owns;
    try {
      const sub = await this.call(`${wabaId}/subscribed_apps`, { method: 'POST' });
      return sub.ok ? { ok: true } : { ok: false, error: sub.json?.error?.message ?? `HTTP ${sub.status}` };
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e) };
    }
  }
}

export function isMetaMediaUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname.endsWith('.fbcdn.net') || u.hostname.endsWith('.facebook.com') || u.hostname.endsWith('.whatsapp.net'));
  } catch {
    return false;
  }
}
