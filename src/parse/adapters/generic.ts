import { Usage } from '../../types';
import { contentText } from '../../util';
import { ParsedRequest, UsageAdapter } from '../adapter';

const INPUT_KEY = /^(input|prompt)_tokens$/;
const OUTPUT_KEY = /^(output|completion)_tokens$/;

/** Depth-limited scan for token-count fields anywhere in a response object. */
function scanUsage(obj: unknown, found: { input?: number; output?: number }, depth = 0): void {
  if (depth > 4 || !obj || typeof obj !== 'object') return;
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof value === 'number') {
      if (INPUT_KEY.test(key)) found.input = value;
      else if (OUTPUT_KEY.test(key)) found.output = value;
    } else if (value && typeof value === 'object') {
      scanUsage(value, found, depth + 1);
    }
  }
}

export class GenericAdapter implements UsageAdapter {
  private found: { input?: number; output?: number } = {};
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
    scanUsage(evt, this.found);
  }

  readResponse(body: unknown): void {
    scanUsage(body, this.found);
    const b = body as { content?: unknown } | null;
    if (b?.content !== undefined) this.text = contentText(b.content);
  }

  finalize(): Usage | null {
    if (this.found.input === undefined && this.found.output === undefined) return null;
    return {
      inFresh: this.found.input ?? 0,
      inCacheRead: 0,
      inCacheWrite: 0,
      out: this.found.output ?? 0,
      estimated: false,
    };
  }

  responseText(): string {
    return this.text;
  }

  providerMsgId(): string | undefined {
    return undefined;
  }
}
