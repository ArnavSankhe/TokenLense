import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { LogEvent } from '../types';

export function localDate(ts: number = Date.now()): string {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/** Append-only daily JSONL log. Single in-process writer, promise-queued. */
export class EventLog {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fileFor(date: string): string {
    return path.join(this.dir, `${date}.jsonl`);
  }

  append(event: LogEvent): void {
    const file = this.fileFor(localDate(event.ts));
    const line = JSON.stringify(event) + '\n';
    this.queue = this.queue.then(() => fs.promises.appendFile(file, line, 'utf8')).catch(() => undefined);
  }

  /** Waits until all queued appends have hit disk (used by tests). */
  flush(): Promise<unknown> {
    return this.queue;
  }

  /** Streams a day's events in order; malformed lines are skipped. */
  async replay(date: string, onEvent: (e: LogEvent) => void): Promise<number> {
    const file = this.fileFor(date);
    if (!fs.existsSync(file)) return 0;
    let skipped = 0;
    const rl = readline.createInterface({
      input: fs.createReadStream(file, 'utf8'),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        onEvent(JSON.parse(line) as LogEvent);
      } catch {
        skipped++;
      }
    }
    return skipped;
  }
}
