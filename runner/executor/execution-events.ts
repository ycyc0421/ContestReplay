import type { ExecutorEvent, ExecutorEventsOptions } from './types.js';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ExecutorEventPayload = DistributiveOmit<ExecutorEvent, 'seq' | 'timestamp'>;

export class ExecutionEvents {
  private events: ExecutorEvent[] = [];
  private outputEventCount = 0;
  private outputBufferedBytes = 0;
  private seq = 0;
  private closed = false;
  private waiters = new Set<() => void>();

  constructor(private readonly maxOutputBufferBytes = 1024 * 1024, private readonly maxOutputBufferEvents = 256) {}

  emit(event: ExecutorEventPayload): void {
    if (this.closed) return;
    const isOutputChunk = event.type === 'stdout' || event.type === 'stderr';
    let payload: ExecutorEventPayload = event;

    if (isOutputChunk) {
      if (this.maxOutputBufferBytes === 0 || this.maxOutputBufferEvents === 0) {
        return;
      }
      let chunk = event.chunk;
      if (chunk.byteLength > this.maxOutputBufferBytes) {
        chunk = Buffer.from(chunk.subarray(chunk.byteLength - this.maxOutputBufferBytes));
        payload = { type: event.type, chunk };
      }
      // Evict oldest stdout/stderr chunks to stay strictly bounded in memory while
      // ALWAYS retaining lifecycle and control events (state_changed, exited, backend_fault, etc.).
      while (
        this.outputEventCount >= this.maxOutputBufferEvents ||
        this.outputBufferedBytes + chunk.byteLength > this.maxOutputBufferBytes
      ) {
        const oldestIdx = this.events.findIndex(ev => ev.type === 'stdout' || ev.type === 'stderr');
        if (oldestIdx === -1) break;
        const evicted = this.events[oldestIdx]!;
        if (evicted.type === 'stdout' || evicted.type === 'stderr') {
          this.outputEventCount = Math.max(0, this.outputEventCount - 1);
          this.outputBufferedBytes = Math.max(0, this.outputBufferedBytes - evicted.chunk.byteLength);
        }
        this.events.splice(oldestIdx, 1);
      }
      this.outputEventCount++;
      this.outputBufferedBytes += chunk.byteLength;
    }

    const entry = {
      ...payload,
      seq: ++this.seq,
      timestamp: new Date().toISOString(),
    } as ExecutorEvent;
    this.events.push(entry);
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  close(): void {
    this.closed = true;
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  async *read(opts?: ExecutorEventsOptions): AsyncIterable<ExecutorEvent> {
    let lastDeliveredSeq = opts?.afterSeq ?? 0;
    while (true) {
      // Snapshot pending events strictly above lastDeliveredSeq so ring-buffer eviction
      // of old stdout/stderr chunks never drifts cursor indices or skips lifecycle events.
      const batch = this.events.filter(ev => ev.seq > lastDeliveredSeq);
      if (batch.length > 0) {
        for (const ev of batch) {
          lastDeliveredSeq = ev.seq;
          yield ev;
        }
        continue;
      }
      if (this.closed || opts?.signal?.aborted) break;
      await new Promise<void>(resolve => {
        const wake = () => {
          this.waiters.delete(wake);
          opts?.signal?.removeEventListener('abort', wake);
          resolve();
        };
        this.waiters.add(wake);
        opts?.signal?.addEventListener('abort', wake, { once: true });
      });
    }
  }

}
