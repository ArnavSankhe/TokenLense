import { Usage } from '../../types';
import { contentText } from '../../util';
import { ParsedRequest, UsageAdapter } from '../adapter';

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export function matchesOpenAI(path: string): boolean {
  return path.includes('/chat/completions') || path.includes('/v1/completions') || path.includes('/v1/responses');
}

export class OpenAIAdapter implements UsageAdapter {
  private usage: OpenAIUsage | null = null;
  private text = '';

  readRequest(body: unknown): ParsedRequest {
    const b = body as { model?: unknown; messages?: unknown } | null;
    const messages: ParsedRequest['messages'] = [];
    if (b && Array.isArray(b.messages)) {
      for (const m of b.messages) {
        const msg = m as { role?: unknown; content?: unknown };
        messages.push({ role: String(msg.role ?? ''), text: contentText(msg.content) });
      }
    }
    return { model: typeof b?.model === 'string' ? b.model : undefined, messages };
  }

  onStreamEvent(evt: unknown): void {
    const e = evt as {
      usage?: OpenAIUsage;
      choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown } }>;
    } | null;
    if (!e || typeof e !== 'object') return;
    if (e.usage) this.usage = e.usage;
    const delta = e.choices?.[0]?.delta?.content;
    if (typeof delta === 'string') this.text += delta;
  }

  readResponse(body: unknown): void {
    const b = body as {
      usage?: OpenAIUsage;
      choices?: Array<{ message?: { content?: unknown } }>;
    } | null;
    if (b?.usage) this.usage = b.usage;
    const content = b?.choices?.[0]?.message?.content;
    if (content !== undefined) this.text = contentText(content);
  }

  finalize(): Usage | null {
    if (!this.usage) return null;
    const cached = num(this.usage.prompt_tokens_details?.cached_tokens);
    return {
      inFresh: Math.max(0, num(this.usage.prompt_tokens) - cached),
      inCacheRead: cached,
      inCacheWrite: 0,
      out: num(this.usage.completion_tokens),
      estimated: false,
    };
  }

  responseText(): string {
    return this.text;
  }
}
