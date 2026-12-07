import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PveSettlementQueue } from '../server/PveSettlementQueue.js';
import type { PveSettlement } from '../server/AccountApiClient.js';

const entry: PveSettlement = { accountId: 'alice', operationId: 'match-1', levelId: 1, contentVersion: 'pinned-version', stars: 3, amount: 20 };
const reward = { success: true, oldLevel: 1, newLevel: 1, totalExp: 20, leveledUp: false, pveStars: { 1: 3 } };

test('trusted PVE reward journal retains pinned level and rewards across restart and failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pve-settlement-'));
  try {
    const file = join(dir, 'queue.json');
    const first = new PveSettlementQueue(file, async () => { throw Error('offline'); });
    first.enqueue(entry);
    assert.equal(await first.attempt(entry), null); assert.equal(first.size, 1);
    assert.throws(() => first.enqueue({ ...entry, stars: 1 }), /冲突/);
    const sent: PveSettlement[] = [];
    const restarted = new PveSettlementQueue(file, async data => { sent.push(data); return reward; });
    await restarted.flush(); assert.deepEqual(sent, [entry]); assert.equal(restarted.size, 0);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('concurrent retries share one Java request and unconfirmed business failure stays queued', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pve-settlement-'));
  try {
    let requests = 0, resolve!: (value: typeof reward) => void;
    const queue = new PveSettlementQueue(join(dir, 'queue.json'), () => {
      requests++; return new Promise(done => { resolve = done; });
    });
    queue.enqueue(entry);
    const a = queue.attempt(entry), b = queue.attempt(entry);
    assert.equal(requests, 1);
    resolve(reward); assert.deepEqual(await Promise.all([a, b]), [reward, reward]); assert.equal(queue.size, 0);
    const rejected = new PveSettlementQueue(join(dir, 'rejected.json'), async () => ({ ...reward, success: false }));
    rejected.enqueue(entry); assert.equal(await rejected.attempt(entry), null); assert.equal(rejected.size, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
