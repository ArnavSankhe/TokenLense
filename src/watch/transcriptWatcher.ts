import * as fs from 'fs';
import * as path from 'path';

const MAX_PARTIAL = 1024 * 1024;

interface FileState {
  offset: number;
  partial: string;
}

export interface WatcherOptions {
  /** e.g. ~/.claude/projects */
  dir: string;
  pollMs: number;
  onLine: (line: string) => void;
  log: (line: string) => void;
}

/**
 * Pure observer over Claude Code session transcripts: polls the projects
 * directory and tails only the bytes appended to today's *.jsonl files.
 * Never touches the request path; missing directories are simply quiet.
 */
export class TranscriptWatcher {
  private states = new Map<string, FileState>();
  private timer: NodeJS.Timeout | undefined;
  private scanning = false;

  constructor(private readonly opts: WatcherOptions) {}

  start(): void {
    void this.scan();
    this.timer = setInterval(() => void this.scan(), this.opts.pollMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Exposed for tests: one full poll cycle. */
  async scan(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const d = new Date();
      const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

      let subdirs: fs.Dirent[];
      try {
        subdirs = await fs.promises.readdir(this.opts.dir, { withFileTypes: true });
      } catch {
        return; // no transcripts dir on this machine — stay quiet
      }
      for (const sub of subdirs) {
        if (!sub.isDirectory()) continue;
        const subPath = path.join(this.opts.dir, sub.name);
        let files: string[];
        try {
          files = await fs.promises.readdir(subPath);
        } catch {
          continue;
        }
        for (const name of files) {
          if (!name.endsWith('.jsonl')) continue;
          const file = path.join(subPath, name);
          let st: fs.Stats;
          try {
            st = await fs.promises.stat(file);
          } catch {
            continue;
          }
          if (st.mtimeMs < dayStart) continue;
          const state = this.states.get(file) ?? { offset: 0, partial: '' };
          if (st.size < state.offset) {
            // truncated/rotated — start over
            state.offset = 0;
            state.partial = '';
          }
          if (st.size > state.offset) {
            await this.tail(file, state, st.size);
            this.states.set(file, state);
          }
        }
      }
    } finally {
      this.scanning = false;
    }
  }

  private tail(file: string, state: FileState, end: number): Promise<void> {
    return new Promise((resolve) => {
      const stream = fs.createReadStream(file, { start: state.offset, end: end - 1, encoding: 'utf8' });
      stream.on('data', (chunk) => {
        state.partial += chunk;
        if (state.partial.length > MAX_PARTIAL) {
          // pathological line — drop rather than grow unbounded
          state.partial = '';
          return;
        }
        let idx: number;
        while ((idx = state.partial.indexOf('\n')) !== -1) {
          const line = state.partial.slice(0, idx);
          state.partial = state.partial.slice(idx + 1);
          if (line.trim()) this.opts.onLine(line);
        }
      });
      stream.on('end', () => {
        state.offset = end;
        resolve();
      });
      stream.on('error', () => resolve());
    });
  }
}
