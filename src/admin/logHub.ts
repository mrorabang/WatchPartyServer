import { v4 as uuidv4 } from 'uuid';
import type { LogEntry, LogLevel, ServerSourceSummary } from './types.js';
import type { AdminStore } from './store.js';

export interface LogQueryFilter {
  server?: string;
  levels?: LogLevel[];
  roomId?: string;
  q?: string;
  limit?: number;
}

export class LogHub {
  private readonly maxBuffer: number;
  private readonly buffer: LogEntry[] = [];
  private readonly sources = new Map<string, ServerSourceSummary>();
  private readonly listeners = new Set<(entry: LogEntry) => void>();
  private readonly store?: AdminStore;

  constructor(options: { maxBuffer?: number; store?: AdminStore } = {}) {
    this.maxBuffer = options.maxBuffer ?? 1000;
    this.store = options.store;
    // Register default built-in server sources so they always appear in Admin UI
    for (const s of ['voice-chat', 'watch-party', 'turn-ice', 'movie-api', 'web-client', 'mobile-client']) {
      this.sources.set(s, {
        server: s,
        lastSeenAt: 0,
        totalCount: 0,
        errorCount: 0,
        warnCount: 0,
      });
    }
  }

  async hydrateFromStore(): Promise<void> {
    if (!this.store) return;
    const saved = await this.store.fetchPersistedErrorLogs(250);
    for (const entry of saved) {
      this.pushToBufferOnly(entry);
    }
  }

  private pushToBufferOnly(entry: LogEntry): void {
    this.buffer.push(entry);
    if (this.buffer.length > this.maxBuffer) {
      this.buffer.shift();
    }
    const prev = this.sources.get(entry.server) || {
      server: entry.server,
      lastSeenAt: 0,
      totalCount: 0,
      errorCount: 0,
      warnCount: 0,
    };
    prev.lastSeenAt = Math.max(prev.lastSeenAt, entry.ts);
    prev.totalCount += 1;
    if (entry.level === 'ERROR' || entry.level === 'FATAL') prev.errorCount += 1;
    if (entry.level === 'WARN') prev.warnCount += 1;
    this.sources.set(entry.server, prev);
  }

  subscribe(listener: (entry: LogEntry) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  log(input: {
    server: string;
    level: LogLevel;
    event: string;
    message: string;
    roomId?: string;
    userId?: string;
    meta?: Record<string, unknown>;
    ts?: number;
  }): LogEntry {
    const entry: LogEntry = {
      id: uuidv4(),
      ts: input.ts ?? Date.now(),
      server: (input.server || 'watch-party').trim().toLowerCase(),
      level: input.level,
      event: input.event.trim(),
      roomId: input.roomId ? input.roomId.trim().toUpperCase() : undefined,
      userId: input.userId,
      message: input.message,
      meta: input.meta,
    };

    this.pushToBufferOnly(entry);
    this.store?.persistErrorLog(entry);

    for (const listener of this.listeners) {
      try {
        listener(entry);
      } catch {
        // ignore listener error
      }
    }

    return entry;
  }

  query(filter: LogQueryFilter = {}): LogEntry[] {
    const serverList = filter.server
      ? filter.server
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      : null;
    const levelSet = filter.levels && filter.levels.length > 0 ? new Set(filter.levels) : null;
    const roomUpper = filter.roomId ? filter.roomId.trim().toUpperCase() : null;
    const keyword = filter.q ? filter.q.trim().toLowerCase() : null;
    const limit = Math.min(this.maxBuffer, Math.max(1, filter.limit ?? 200));

    const matched: LogEntry[] = [];
    for (let i = this.buffer.length - 1; i >= 0 && matched.length < limit; i--) {
      const e = this.buffer[i];
      if (serverList && !serverList.includes(e.server)) continue;
      if (levelSet && !levelSet.has(e.level)) continue;
      if (roomUpper && e.roomId !== roomUpper) continue;
      if (keyword) {
        const hay = `${e.event} ${e.message} ${e.roomId || ''} ${e.userId || ''} ${e.server}`.toLowerCase();
        if (!hay.includes(keyword)) continue;
      }
      matched.push(e);
    }

    return matched.reverse();
  }

  clear(server?: string): number {
    if (!server) {
      const count = this.buffer.length;
      this.buffer.length = 0;
      return count;
    }
    const target = server.trim().toLowerCase();
    const before = this.buffer.length;
    const remaining = this.buffer.filter((e) => e.server !== target);
    this.buffer.length = 0;
    this.buffer.push(...remaining);
    return before - remaining.length;
  }

  getSources(): ServerSourceSummary[] {
    return Array.from(this.sources.values()).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  getErrorStats(now = Date.now()): {
    totalBuffered: number;
    errorsLast15m: number;
    errorsLast60m: number;
    warnsLast60m: number;
    byServerLast60m: Record<string, number>;
    timelinePer5Min: { bucketTs: number; errors: number; warns: number }[];
  } {
    const cutoff15m = now - 15 * 60_000;
    const cutoff60m = now - 60 * 60_000;
    let errorsLast15m = 0;
    let errorsLast60m = 0;
    let warnsLast60m = 0;
    const byServerLast60m: Record<string, number> = {};

    const bucketMs = 5 * 60_000;
    const bucketCount = 12; // 60 minutes in 5-min slices
    const currentBucket = Math.floor(now / bucketMs) * bucketMs;
    const timeline = Array.from({ length: bucketCount }, (_, idx) => ({
      bucketTs: currentBucket - (bucketCount - 1 - idx) * bucketMs,
      errors: 0,
      warns: 0,
    }));

    for (const e of this.buffer) {
      if (e.ts < cutoff60m) continue;
      const isErr = e.level === 'ERROR' || e.level === 'FATAL';
      const isWarn = e.level === 'WARN';
      if (isErr) {
        errorsLast60m += 1;
        if (e.ts >= cutoff15m) errorsLast15m += 1;
        byServerLast60m[e.server] = (byServerLast60m[e.server] || 0) + 1;
      } else if (isWarn) {
        warnsLast60m += 1;
      }

      if (isErr || isWarn) {
        const bTs = Math.floor(e.ts / bucketMs) * bucketMs;
        const slot = timeline.find((t) => t.bucketTs === bTs);
        if (slot) {
          if (isErr) slot.errors += 1;
          else slot.warns += 1;
        }
      }
    }

    return {
      totalBuffered: this.buffer.length,
      errorsLast15m,
      errorsLast60m,
      warnsLast60m,
      byServerLast60m,
      timelinePer5Min: timeline,
    };
  }
}
