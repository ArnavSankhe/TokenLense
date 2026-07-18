const MAX_LINE_BUFFER = 64 * 1024;

/**
 * Incremental SSE line scanner. Chunks are handed in and dropped; only a
 * partial-line buffer (capped) survives between chunks. On overflow the
 * scanner degrades silently — the session falls back to estimation.
 */
export class SseScanner {
  private buf = '';
  private overflowed = false;

  constructor(private readonly onEvent: (evt: unknown) => void) {}

  push(chunk: Buffer): void {
    if (this.overflowed) return;
    this.buf += chunk.toString('utf8');
    if (this.buf.length > MAX_LINE_BUFFER) {
      this.buf = '';
      this.overflowed = true;
      return;
    }
    let idx: number;
    while ((idx = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, idx).replace(/\r$/, '');
      this.buf = this.buf.slice(idx + 1);
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (payload && payload !== '[DONE]') {
          try {
            this.onEvent(JSON.parse(payload));
          } catch {
            // non-JSON data lines are ignored
          }
        }
      }
    }
  }
}
