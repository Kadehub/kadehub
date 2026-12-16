import Anthropic from '@anthropic-ai/sdk';
import type { AiGateway, AiResponse } from '../email-agent/ai.service';
import { costOf } from '../email-agent/ai.service';
import { SHOP_TOOLS, ToolContext, executeTool } from './wa-tools';
import { historyToTurns, StoredMessage } from './wa-pure';
import { SUMMARY_PROMPT } from './wa-prompts';

type Block = Anthropic.Beta.Messages.BetaContentBlockParam;
type Turn = Anthropic.Beta.Messages.BetaMessageParam;

export const MAX_TOOL_ROUNDS = 8;

/** A photo or PDF the customer sent this turn, already downloaded. */
export interface TurnMedia { messageId: number; mime: string; base64: string }

export interface UsageRecord { purpose: string; model: string; usage: any; cost: number }

export interface TurnInput {
  gateway: AiGateway;
  model: string;
  effort: string;
  stableSystem: string;
  dynamicSystem: string;
  history: StoredMessage[];
  pending: StoredMessage[];
  media: TurnMedia[];
  ctx: ToolContext;
  record: (u: UsageRecord) => Promise<void>;
  /** The assistant's tools (default: the shop's). Calls to any other tool are refused. */
  tools?: Anthropic.Beta.Messages.BetaTool[];
}

export interface TurnResult {
  text: string;
  stopReason: string | null;
  rounds: number;
  toolCalls: { name: string; isError: boolean }[];
  costUsd: number;
}

/** This turn's customer messages as one user turn, with photos and PDFs attached. */
export function pendingToContent(pending: StoredMessage[], media: TurnMedia[]): Block[] {
  const byId = new Map(media.map(m => [m.messageId, m]));
  const blocks: Block[] = [];
  for (const m of pending) {
    const file = byId.get(m.id);
    const body = (m.body ?? '').trim();
    if (file?.mime === 'application/pdf') {
      blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: file.base64 } });
      blocks.push({ type: 'text', text: `(PDF) ${body || '[document]'}` });
    } else if (file) {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: file.mime as 'image/jpeg', data: file.base64 } });
      blocks.push({ type: 'text', text: body ? `(photo) ${body}` : '(photo — what is it? find the closest catalogue items)' });
    } else if (m.kind === 'audio') {
      blocks.push({ type: 'text', text: "[The customer sent a voice message. You can't listen to it: kindly ask them to type it, or send a photo.]" });
    } else if (m.kind === 'image' || m.kind === 'document' || m.kind === 'video' || m.kind === 'sticker') {
      blocks.push({ type: 'text', text: `[The customer sent a ${m.kind}${body ? ` with the text: ${body}` : ''}. It could not be shown to you.]` });
    } else {
      blocks.push({ type: 'text', text: body || `[${m.kind}]` });
    }
  }
  return blocks.length ? blocks : [{ type: 'text', text: '(empty message)' }];
}

/** Supported image types for Claude vision. */
export const VISION_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf']);

export async function runTurn(o: TurnInput): Promise<TurnResult> {
  const tools = o.tools ?? SHOP_TOOLS;
  o.ctx.allowed ??= new Set(tools.map(t => t.name));
  const system: Anthropic.Beta.Messages.BetaTextBlockParam[] = [
    // Stable: cached together with the tool definitions that render before it
    { type: 'text', text: o.stableSystem, cache_control: { type: 'ephemeral' } },
    // Volatile, after the breakpoint
    { type: 'text', text: o.dynamicSystem },
  ];
  const messages: Turn[] = historyToTurns(o.history).map(t => ({ role: t.role, content: t.content }));
  const turn = pendingToContent(o.pending, o.media);
  const last = messages[messages.length - 1];
  if (last && last.role === 'user') {
    const prev: Block[] = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : (last.content as Block[]);
    messages[messages.length - 1] = { role: 'user', content: [...prev, ...turn] };
  } else {
    messages.push({ role: 'user', content: turn });
  }

  const result: TurnResult = { text: '', stopReason: null, rounds: 0, toolCalls: [], costUsd: 0 };
  while (result.rounds < MAX_TOOL_ROUNDS) {
    result.rounds++;
    const res: AiResponse = await o.gateway.create({
      model: o.model,
      max_tokens: 16000,
      system,
      tools,
      messages,
      output_config: { effort: o.effort as 'low' | 'medium' | 'high' },
    } as any);
    const model = res.model || o.model;
    const { cost } = costOf(model, res.usage);
    result.costUsd += cost;
    await o.record({ purpose: 'reply', model, usage: res.usage, cost }).catch(() => undefined);
    result.stopReason = res.stop_reason ?? null;

    if (res.stop_reason === 'refusal') {
      o.ctx.escalation ??= { reason: 'The AI could not answer this message. Please read the chat and reply.' };
      result.text = '';
      break;
    }
    const text = res.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('\n').trim();
    if (res.stop_reason !== 'tool_use') {
      // max_tokens: a cut-off reply must never reach the customer
      if (res.stop_reason === 'max_tokens') {
        o.ctx.escalation ??= { reason: 'The AI reply was too long and was cut off. Please reply yourself.' };
        result.text = '';
      } else {
        result.text = text;
      }
      break;
    }

    // Assistant turn unchanged (thinking blocks included), then every tool result in one user turn
    messages.push({ role: 'assistant', content: res.content as unknown as Block[] });
    const uses = res.content.filter(b => b.type === 'tool_use') as unknown as { id: string; name: string; input: unknown }[];
    const results: Block[] = [];
    // One at a time: tools share the cart in ctx
    for (const tu of uses) {
      const r = await executeTool(tu.name, tu.input, o.ctx);
      result.toolCalls.push({ name: tu.name, isError: !!r.isError });
      results.push({ type: 'tool_result', tool_use_id: tu.id, content: r.content, ...(r.isError ? { is_error: true } : {}) } as Block);
    }
    messages.push({ role: 'user', content: results });
    if (text) result.text = text;
  }
  if (result.rounds >= MAX_TOOL_ROUNDS && result.stopReason === 'tool_use') {
    o.ctx.escalation ??= { reason: 'The AI needed too many steps for this message. Please take over.' };
    result.text = '';
  }
  return result;
}

/** Folds older messages into the chat's rolling summary (long-term memory). Null when it can't. */
export async function summarise(o: {
  gateway: AiGateway; model: string; previous: string | null; messages: StoredMessage[]; record: (u: UsageRecord) => Promise<void>;
}): Promise<string | null> {
  const transcript = o.messages
    .filter(m => !['pending_approval', 'discarded', 'failed'].includes(m.status) && m.author !== 'system')
    .map(m => `${m.direction === 'in' ? 'Customer' : m.author === 'staff' ? 'Team' : 'Business'}: ${m.body ?? `[${m.kind}]`}`)
    .join('\n')
    .slice(0, 30_000);
  if (!transcript) return null;
  const res = await o.gateway.create({
    model: o.model,
    max_tokens: 4000,
    output_config: { effort: 'low' },
    system: SUMMARY_PROMPT,
    messages: [{ role: 'user', content: `${o.previous ? `Earlier summary:\n${o.previous}\n\n` : ''}New messages:\n${transcript}\n\nWrite the updated summary.` }],
  } as any);
  const model = res.model || o.model;
  await o.record({ purpose: 'summary', model, usage: res.usage, cost: costOf(model, res.usage).cost }).catch(() => undefined);
  if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') return null;
  const text = res.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('\n').trim();
  return text ? text.slice(0, 2000) : null;
}
