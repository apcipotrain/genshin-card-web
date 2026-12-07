import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PveExpResult, PveSettlement } from './AccountApiClient.js';

/** Completed authoritative matches survive transient Java failure; never accepts client rewards. */
export class PveSettlementQueue {
  private pending = new Map<string, PveSettlement>();
  private inFlight = new Map<string, Promise<PveExpResult | null>>();
  constructor(private readonly file: string, private readonly send: (entry: PveSettlement) => Promise<PveExpResult>) {
    if (existsSync(file)) for (const entry of JSON.parse(readFileSync(file, 'utf8')) as PveSettlement[]) this.pending.set(this.key(entry), entry);
  }
  private key(entry: PveSettlement) { return `${entry.accountId}:${entry.operationId}`; }
  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file + '.tmp', JSON.stringify([...this.pending.values()]), 'utf8');
    renameSync(this.file + '.tmp', this.file);
  }
  enqueue(entry: PveSettlement): void {
    const key = this.key(entry), existing = this.pending.get(key);
    if (existing && JSON.stringify(existing) !== JSON.stringify(entry)) throw Error('PVE结算编号冲突');
    this.pending.set(key, entry); this.save();
  }
  async attempt(entry: PveSettlement): Promise<PveExpResult | null> {
    const key = this.key(entry), active = this.inFlight.get(key);
    if (active) return active;
    const task = (async () => {
      try {
        const result = await this.send(entry);
        if (!result.success) return null;
        this.pending.delete(key);
        try { this.save(); } catch (error) { this.pending.set(key, entry); throw error; }
        return result;
      } catch { console.warn('[PVE Settlement] 结算已保留，等待账号服务恢复后重试'); return null; }
    })();
    this.inFlight.set(key, task);
    try { return await task; } finally { this.inFlight.delete(key); }
  }
  async flush(): Promise<void> { for (const entry of [...this.pending.values()]) await this.attempt(entry); }
  get size(): number { return this.pending.size; }
}
