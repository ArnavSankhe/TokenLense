import * as crypto from 'crypto';
import { Msg } from './types';

export function sha256(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** 12-char base36 id */
export function newId(): string {
  return crypto.randomBytes(9).readBigUInt64BE(0).toString(36).slice(0, 12).padStart(12, '0');
}

/** chars/4 heuristic; only used when the provider reported no usage. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

/** h_i = sha256(h_{i-1} + '|' + role + '|' + text), h_-1 = '' */
export function buildChain(messages: Msg[]): string[] {
  const chain: string[] = [];
  let prev = '';
  for (const m of messages) {
    prev = sha256(prev + '|' + m.role + '|' + m.text);
    chain.push(prev);
  }
  return chain;
}

/** Extract plain text from an Anthropic/OpenAI-style content field (string or block array). */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
          return (block as { text: string }).text;
        }
        return JSON.stringify(block);
      })
      .join('');
  }
  return content === undefined || content === null ? '' : JSON.stringify(content);
}
