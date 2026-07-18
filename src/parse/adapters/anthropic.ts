import { Usage } from '../../types';
import { contentText } from '../../util';
import { ParsedRequest, UsageAdapter } from '../adapter';

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export function matchesAnthropic(path: string): boolean {
  return path.includes('/v1/messages');
}

export class AnthropicAdapter implements UsageAdapter {
  private usage: AnthropicUsage | null = null;
  private maxOut = 0;
  private text = '';
  private msgId: string | undefined;

  readRequest(body: unknown): ParsedRequest {
    const b = body as { model?: unknown; system?: unknown; messages?: unknown } | null;
    const messages: ParsedRequest['messages'] = [];
    if (b && typeof b === 'object') {
      if (b.system !== undefined) {
        messages.push({ role: 'system', text: contentText(b.system) });
      }
      if (Array.isArray(b.messages)) {
        for (const m of b.messages) {
          const msg = m as { role?: unknown; content?: unknown };
          messages.push({ role: String(msg.role ?? ''), text: contentText(msg.content) });
        }
      }
    }
    return { model: typeof b?.model === 'string' ? b.model : undefined, messages };
  }

  onStreamEvent(evt: unknown): void {
    const e = evt as {
      type?: unknown;
      message?: { usage?: AnthropicUsage; id?: unknown };
      usage?: AnthropicUsage;
      delta?: { text?: unknown };
    } | null;
    if (!e || typeof e !== 'object') return;
    if (e.type === 'message_start' && e.message?.usage) {
      this.usage = { ...this.usage, ...e.message.usage };
      if (typeof e.message.id === 'string') this.msgId = e.message.id;
    } else if (e.type === 'message_delta' && e.usage) {
      // output_tokens in message_delta is cumulative — keep the max seen
      this.maxOut = Math.max(this.maxOut, num(e.usage.output_tokens));
      this.usage = { ...this.usage, ...e.usage, output_tokens: this.maxOut };
    } else if (e.type === 'content_block_delta' && typeof e.delta?.text === 'string') {
      this.text += e.delta.text;
    }
  }

  readResponse(body: unknown): void {
    const b = body as { usage?: AnthropicUsage; content?: unknown; id?: unknown } | null;
    if (b?.usage) this.usage = b.usage;
    if (b?.content !== undefined) this.text = contentText(b.content);
    if (typeof b?.id === 'string') this.msgId = b.id;
  }

  finalize(): Usage | null {
    if (!this.usage) return null;
    return {
      inFresh: num(this.usage.input_tokens),
      inCacheRead: num(this.usage.cache_read_input_tokens),
      inCacheWrite: num(this.usage.cache_creation_input_tokens),
      out: Math.max(num(this.usage.output_tokens), this.maxOut),
      estimated: false,
    };
  }

  responseText(): string {
    return this.text;
  }

  providerMsgId(): string | undefined {
    return this.msgId;
  }
}
