import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { PveMatchService, computePveStars, resolvePveTurnOrder } from '../server/PveMatchService.js';
import { GameHost } from '../server/GameHost.js';
import type { PveSettlementQueue } from '../server/PveSettlementQueue.js';
import type { PublicAccount, PveSettlement } from '../server/AccountApiClient.js';
import { getContentCatalog } from '../src/data/heroes.js';
import { Faction } from '../src/core/types.js';
import type { Socket } from 'socket.io';

const account: PublicAccount = { id: 'account', name: 'player', nickname: 'Player', avatar: '', level: 100, exp: 0, createdAt: 1, pveStars: {} };
const socket = (id = 'socket') => ({ id, connected: true, events: [] as { event: string; data: any }[], emit(event: string, data: any) { this.events.push({ event, data }); } });
const selection = (client: ReturnType<typeof socket>) => client.events.filter(e => e.event === 'pve_hero_select').at(-1)!.data;

function fixture() {
  const catalog = structuredClone(getContentCatalog());
  const level = catalog.chapters[0].levels[0];
  let now = 0, hostArgs: any[], finish!: () => void;
  const completion = new Promise<void>(resolve => { finish = resolve; });
  const sent: PveSettlement[] = [];
  let rewardAvailable = true;
  const queue = { enqueue(entry: PveSettlement) { sent.push(entry); }, async attempt() { return rewardAvailable
    ? { success: true, oldLevel: 1, newLevel: 1, totalExp: 20, leveledUp: false, pveStars: { [level.id]: 3 } } : null; } };
  const players = Array.from({ length: level.allyCount + level.enemyCount }, (_, id) => ({ id, faction: id < level.allyCount ? Faction.Ally : Faction.Enemy, isDead: false }));
  const host = { winner: '友方阵营', deckPileCount: 120, aborted: false, disconnected: [] as string[], delays: [] as unknown[], ready: [] as unknown[],
    async initGame() {}, start() { return completion; }, abort() { this.aborted = true; },
    getSanitizedPlayers() { return players; }, getStateSnapshot() { return { players }; }, getMonarchRegion() { return '蒙德'; },
    getGameResultData() { return { killStats: {}, escapedPlayerIds: [] }; },
    handleDisconnect(id: string) { this.disconnected.push(id); }, handleReconnect() { return { mode: 'pve', roomId: hostArgs[0] }; },
    resumeReady(id: string, ticket: string) { this.ready.push([id, ticket]); return true; }, setPveAIDelay(value: unknown) { this.delays.push(value); } };
  const service = new PveMatchService({} as any, async () => catalog, queue as unknown as PveSettlementQueue,
    (...args) => { hostArgs = args; return host as unknown as GameHost; }, () => now);
  const client = socket();
  const prepare = () => service.prepare(account, 'token', client as unknown as Socket, level.id, 300);
  async function pickAll() {
    while (!client.events.some(e => e.event === 'game_start')) {
      const current = selection(client);
      await service.pick(account.id, client as unknown as Socket, { matchId: current.matchId, heroId: current.candidates[0], pickIndex: current.pickIndex });
    }
  }
  return { service, client, catalog, level, host, players, sent, queue, prepare, pickAll, finish, get args() { return hostArgs; },
    set now(value: number) { now = value; }, set rewardAvailable(value: boolean) { rewardAvailable = value; } };
}

test('PVE candidates are server-selected, pinned and replay-safe; friendly/enemy seats retain database order', async () => {
  const f = fixture();
  await f.prepare();
  try {
    const first = selection(f.client);
    assert.equal(first.contentVersion, f.catalog.version);
    assert.equal(first.candidates.length, 3);
    assert.equal(first.pickIndex, 0);
    assert.ok(first.candidates.every((id: string) => !f.level.bannedHeroes.includes(id)));
    await assert.rejects(f.service.pick(account.id, f.client as any, { matchId: first.matchId, heroId: f.level.bannedHeroes[0], pickIndex: 0 }), /候选/);
    await f.service.pick(account.id, f.client as any, { matchId: first.matchId, heroId: first.candidates[0], pickIndex: 0 });
    const second = selection(f.client);
    assert.equal(second.pickIndex, 1);
    assert.ok(!second.candidates.includes(first.candidates[0]));
    await assert.rejects(f.service.pick(account.id, f.client as any, { matchId: first.matchId, heroId: second.candidates[0], pickIndex: 0 }), /候选/);
    await f.pickAll();
    const start = f.client.events.find(e => e.event === 'game_start')!.data;
    assert.equal(start.mode, 'pve'); assert.equal(start.yourPlayerId, 0);
    assert.equal(start.players.length, f.level.allyCount + f.level.enemyCount);
    assert.equal(f.args[2].filter((slot: any) => slot.token).length, 1);
    assert.deepEqual(f.args[2].slice(f.level.allyCount).map((slot: any) => slot.heroId), f.level.enemyHeroes);
    assert.deepEqual(start.pve.turnOrder, [0, 1, 2, 3]);
    await assert.rejects(f.service.pick(account.id, f.client as any, { matchId: first.matchId, heroId: second.candidates[0], pickIndex: 1 }), /失效/);
  } finally { f.service.leave(account.id); f.finish(); }
});

test('PVE checks unlocks, account exclusion, original socket ownership and bounded draft expiry', async () => {
  const f = fixture();
  await assert.rejects(f.service.prepare({ ...account, level: 0 }, 'token', f.client as any, f.level.id), /解锁/);
  const laterLevel = f.catalog.chapters[1].levels[0];
  await assert.rejects(f.service.prepare(account, 'token', f.client as any, laterLevel.id), /解锁/);
  await assert.rejects(f.service.prepare(account, 'token', f.client as any, -1), /未开放/);
  await assert.rejects(f.service.prepare(account, 'token', f.client as any, '1'), /编号/);
  await f.prepare();
  const first = selection(f.client);
  await f.prepare(); assert.equal(selection(f.client).matchId, first.matchId, 'repeat prepare replays existing draft');
  await assert.rejects(f.service.prepare(account, 'other-token', socket('other') as any, f.level.id), /进行中/);
  await assert.rejects(f.service.pick(account.id, socket('other') as any, { matchId: first.matchId, heroId: first.candidates[0], pickIndex: 0 }), /失效/);
  f.service.leave(account.id, f.client.id, 'different-match'); assert.equal(f.service.hasAccount(account.id), true);
  f.now = PveMatchService.DRAFT_TTL_MS;
  await assert.rejects(f.service.pick(account.id, f.client as any, { matchId: first.matchId, heroId: first.candidates[0], pickIndex: 0 }), /超时/);
  assert.equal(f.service.hasAccount(account.id), false);
});

test('concurrent prepares reserve the stable account ID before catalog I/O', async () => {
  let release!: (value: ReturnType<typeof getContentCatalog>) => void;
  const wait = new Promise<ReturnType<typeof getContentCatalog>>(resolve => { release = resolve; });
  const service = new PveMatchService({} as any, () => wait, {} as any);
  const client = socket();
  const first = service.prepare(account, 'token', client as any, 1);
  assert.equal(service.hasAccount(account.id), true);
  await assert.rejects(service.prepare(account, 'other', socket('second') as any, 1), /进行中/);
  release(getContentCatalog()); await first;
  assert.equal(selection(client).resuming, false);
  const restored = socket('restored-draft');
  assert.equal(service.reconnect(account.id, 'token', restored as any), true);
  assert.equal(selection(restored).resuming, true);
  assert.deepEqual(selection(restored).candidates, selection(client).candidates);
  service.leave(account.id);
});

test('only the live server outcome creates a trusted reward; completed match is removed', async () => {
  const f = fixture(); await f.prepare(); await f.pickAll();
  const matchId = selection(f.client).matchId;
  f.finish(); await tick();
  assert.deepEqual(f.sent, [{ accountId: account.id, operationId: matchId, levelId: f.level.id, contentVersion: f.catalog.version, stars: 3, amount: 20 }]);
  const over = f.client.events.find(e => e.event === 'game_over')!.data;
  assert.equal(over.stars, 3); assert.deepEqual(over.pveStars, { [f.level.id]: 3 });
  assert.equal(over.expByPlayerId[0].totalExp, 20); assert.equal(over.settlementPending, false);
  assert.equal(f.service.hasAccount(account.id), false); assert.equal(f.host.aborted, true);
});

test('a Java outage preserves server outcome with pending status; departure never awards a result', async () => {
  const pending = fixture(); pending.rewardAvailable = false;
  await pending.prepare(); await pending.pickAll(); pending.finish(); await tick();
  const over = pending.client.events.find(e => e.event === 'game_over')!.data;
  assert.equal(pending.sent.length, 1); assert.equal(over.settlementPending, true); assert.equal(over.pveStars, undefined);
  const left = fixture(); await left.prepare(); await left.pickAll();
  left.service.leaveSession('token', left.client.id); left.finish(); await tick();
  assert.deepEqual(left.sent, []); assert.equal(left.host.aborted, true);
});

test('PVE disconnect recovers only the authenticated session and ready ticket; explicit exit aborts', async () => {
  const f = fixture(); await f.prepare(); await f.pickAll();
  f.service.disconnect(f.client.id); assert.deepEqual(f.host.disconnected, [f.client.id]);
  const recovered = socket('recovered');
  assert.throws(() => f.service.reconnect(account.id, 'forged-token', recovered as any), /原登录会话/);
  assert.equal(f.service.reconnect(account.id, 'token', recovered as any), true);
  assert.equal(recovered.events.at(-1)!.event, 'game_resume');
  const matchId = selection(f.client).matchId;
  assert.equal(f.service.resumeReady('forged-token', recovered as any, { roomId: matchId, resumeId: 'ticket' }), false);
  assert.equal(f.service.resumeReady('token', recovered as any, { roomId: matchId, resumeId: 'ticket' }), true);
  f.service.setAIDelay(account.id, recovered.id, 500); assert.deepEqual(f.host.delays, [500]);
  f.service.leave(account.id, recovered.id, matchId); assert.equal(f.host.aborted, true); f.finish(); await tick();
});

test('star counts depend on authoritative friendly deaths and exact winning faction', () => {
  const f = fixture();
  assert.equal(computePveStars('友方阵营', f.players), 3);
  f.players[0].isDead = true; assert.equal(computePveStars('友方阵营', f.players), 2);
  f.players[1].isDead = true; assert.equal(computePveStars('友方阵营', f.players), 1);
  assert.equal(computePveStars('敌方阵营', f.players), 0);
  assert.equal(computePveStars('aborted', f.players), 0);
  assert.equal(computePveStars('友方阵营', []), 0);
});

test('database enemy IDs resolve to enemy seats even when an ally chose the same hero', () => {
  const f = fixture(), level = { ...f.level, allyCount: 2, enemyCount: 1, enemyHeroes: ['kaeya'], turnOrder: ['main', 'kaeya', 'ally1'] };
  assert.deepEqual(resolvePveTurnOrder(level, ['kaeya', 'venti', 'kaeya']), [0, 2, 1]);
  assert.throws(() => resolvePveTurnOrder({ ...level, turnOrder: ['main', 'main', 'ally1'] }, ['kaeya', 'venti', 'kaeya']), /顺序/);
});


test('initialization failures release the PVE account reservation', async () => {
  for (const constructorFails of [true, false]) {
    const catalog = getContentCatalog(), client = socket();
    const service = new PveMatchService({} as any, async () => catalog, {} as any, () => {
      if (constructorFails) throw Error('constructor failed');
      return { initGame: async () => { throw Error('init failed'); }, abort() {} } as any;
    });
    await service.prepare(account, 'token', client as any, 1);
    let step = selection(client);
    while (step.pickIndex < step.allyCount - 1) {
      await service.pick(account.id, client as any, { matchId: step.matchId, heroId: step.candidates[0], pickIndex: step.pickIndex });
      step = selection(client);
    }
    await assert.rejects(service.pick(account.id, client as any, { matchId: step.matchId, heroId: step.candidates[0], pickIndex: step.pickIndex }), /failed/);
    assert.equal(service.hasAccount(account.id), false);
    await service.prepare(account, 'token', client as any, 1);
    service.leave(account.id);
  }
});

test('leaving during catalog I/O cancels preparation before a draft can appear', async () => {
  let release!: (value: ReturnType<typeof getContentCatalog>) => void;
  const catalogWait = new Promise<ReturnType<typeof getContentCatalog>>(resolve => { release = resolve; });
  const service = new PveMatchService({} as any, () => catalogWait, {} as any);
  const client = socket();
  const pending = service.prepare(account, 'token', client as any, 1);
  service.leaveSession('token', client.id);
  release(getContentCatalog()); await pending;
  assert.equal(service.hasAccount(account.id), false);
  assert.deepEqual(client.events, []);
});

test('reconnecting while Java is settling preserves the match and delivers the result', async () => {
  const f = fixture();
  let release!: (value: any) => void;
  f.queue.attempt = () => new Promise(resolve => { release = resolve; });
  let allowFinal = false;
  f.host.handleReconnect = (...args: any[]) => { allowFinal = args[2] === true; return allowFinal ? { mode: 'pve', roomId: f.args[0] } : null as any; };
  await f.prepare(); await f.pickAll(); f.finish(); await tick();
  assert.equal(f.sent.length, 1);
  f.service.disconnect(f.client.id);
  const recovered = socket('settling-reconnect');
  assert.equal(f.service.reconnect(account.id, 'token', recovered as any), true);
  assert.equal(allowFinal, true);
  assert.equal(f.service.hasAccount(account.id), true);
  release({ success: true, totalExp: 20, oldLevel: 1, newLevel: 1, leveledUp: false, pveStars: { 1: 3 } });
  await tick();
  assert.equal(recovered.events.at(-1)?.event, 'game_over');
  assert.equal(recovered.events.at(-1)?.data.expByPlayerId[0].totalExp, 20);
  assert.equal(f.service.hasAccount(account.id), false);
});
