import { UsageAdapter } from './adapter';
import { AnthropicAdapter, matchesAnthropic } from './adapters/anthropic';
import { matchesOpenAI, OpenAIAdapter } from './adapters/openai';
import { GenericAdapter } from './adapters/generic';

export function pickAdapter(path: string): UsageAdapter {
  if (matchesAnthropic(path)) return new AnthropicAdapter();
  if (matchesOpenAI(path)) return new OpenAIAdapter();
  return new GenericAdapter();
}
