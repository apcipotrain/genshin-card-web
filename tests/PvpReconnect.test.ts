import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { RemotePlayerDriver } from '../server/RemotePlayerDriver';
import { GameHost } from '../server/GameHost';
import { GameEvent } from '../src/core/types';
import { getContentCatalog } from '../src/data/heroes';
import { HumanWebUIDriver } from '../src/ui/GamePage';
import { GameSession } from '../src/core/GameSession';
import { socketManager } from '../src/network/SocketManager';

class Socket extends EventEmitter {
  sent: Array<{ event: string; data: any }> = [];
  constructor(readonly id: string) { super(); }
  override emit(event: string, ...args: any[]) {
    if (event !== 'prompt_response') this.sent.push({ event, data: args[0] });
    return super.emit(event, ...args);
  }
  get prompts() { return this.sent.filter(item => item.event === 'prompt').map(item => item.data); }
  answer(requestId: string, result: unknown) { this.emit('prompt_response', { requestId, result }); }
}

test('remote reconnect replays the same pending request with only its remaining deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const originalNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  const oldSocket = new Socket('old'), nextSocket = new Socket('new');
  const driver = new RemotePlayerDriver(0, oldSocket as any);
  try {
    let settled = false;
    const pending = driver.promptYesNo('继续原技能？').then(value => { settled = true; return value; });
    const original = oldSocket.prompts[0];
    driver.detachSocket();
    now += 5000; t.mock.timers.tick(5000);
    driver.updateSocket(nextSocket as any, false);
    oldSocket.answer(original.requestId, false);
    nextSocket.answer(original.requestId, false);
    await Promise.resolve();
    assert.equal(settled, false, 'neither revoked socket nor an uninitialized board may decide');
    assert.deepEqual(nextSocket.prompts, []);
    driver.resumePendingRequests();
    assert.equal(nextSocket.prompts[0].requestId, original.requestId);
    assert.equal(nextSocket.prompts[0].deadline, original.deadline);
    assert.equal(nextSocket.prompts[0].timeoutSec, 10);
    nextSocket.answer(original.requestId, true);
    assert.equal(await pending, true);
    assert.equal(nextSocket.sent.filter(item => item.event === 'prompt_closed').length, 1);
    nextSocket.answer(original.requestId, false);
    assert.equal(nextSocket.sent.filter(item => item.event === 'prompt_closed').length, 1);
  } finally { driver.dispose(); Date.now = originalNow; }
});

test('offline requests expire once at the old deadline and are never replayed after recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const oldSocket = new Socket('offline'), nextSocket = new Socket('returned');
  const driver = new RemotePlayerDriver(0, oldSocket as any);
  try {
    const pending = driver.promptYesNo('过期的询问');
    const original = oldSocket.prompts[0];
    driver.detachSocket();
    t.mock.timers.tick(15_000);
    assert.equal(await pending, false);
    driver.updateSocket(nextSocket as any);
    assert.deepEqual(nextSocket.prompts, []);
    nextSocket.answer(original.requestId, true);
    const later = driver.promptYesNo('下一次询问');
    assert.notEqual(nextSocket.prompts[0].requestId, original.requestId);
    nextSocket.answer(original.requestId, true);
    nextSocket.answer(nextSocket.prompts[0].requestId, false);
    assert.equal(await later, false);
  } finally { driver.dispose(); }
});

async function hostFixture(pve = false) {
  const oldSocket = new Socket('host-old');
  const sockets = new Map<string, Socket>([[oldSocket.id, oldSocket]]);
  const io = { sockets: { sockets }, to: (id: string) => ({ emit: (event: string, data: any) => sockets.get(id)?.emit(event, data) }) };
  const slots = ['furina', 'kaeya'].map((heroId, index) => ({ heroId, index, token: index === 0 ? 'verified-session' : null }));
  const host = new GameHost('recover-room', io as any, slots as any, 1, new Map(), new Map([['verified-session', oldSocket.id]]), undefined, getContentCatalog(), pve ? { matchId: 'recover-room', chapterId: 'mondstadt', levelId: 1, level: { ...getContentCatalog().chapters[0].levels[0], allyCount: 1, enemyCount: 1 }, turnOrder: [0, 1] } : undefined);
  await host.initGame([]);
  const core = host as any;
  core.gameStarted = true;
  core.startedAt = Date.now() - 20_000;
  return { host, core, oldSocket, sockets };
}

test('GameHost restores the authenticated seat and latest phase before replaying any decision', async () => {
  const g = await hostFixture();
  try {
    const pending = g.core.drivers.get(0).promptYesNo('原技能选择');
    const request = g.oldSocket.prompts[0];
    g.host.handleDisconnect(g.oldSocket.id);
    assert.equal(g.host.hasAnyHumanPlayer(), false);
    assert.equal(g.host.hasReconnectableHumanPlayer(), true, 'the last player can still recover');
    const next = new Socket('host-new'); g.sockets.set(next.id, next);
    assert.equal(g.host.handleReconnect('someone-else', next as any), null);
    const snapshot = g.host.handleReconnect('verified-session', next as any);
    assert.equal(snapshot.yourPlayerId, 0);
    assert.equal(snapshot.contentVersion, getContentCatalog().version);
    assert.ok(snapshot.elapsedMs >= 20_000);
    assert.equal(g.host.getPlayerIdForSocketId(g.oldSocket.id), undefined);
    assert.equal(g.host.getPlayerIdForSocketId(next.id), 0);
    g.core.eventBus.emit(GameEvent.TurnStarted, { playerId: 1, round: 4, turn: 2 });
    g.core.eventBus.emit(GameEvent.PhaseChanged, { playerId: 1, phase: 'Discard' });
    assert.deepEqual(next.prompts, []);
    assert.equal(g.host.resumeReady(next.id, 'forged-ticket'), false);
    assert.equal(g.host.resumeReady(next.id, snapshot.resumeId), true);
    const restored = next.sent.find(item => item.event === 'game_resume_state')!.data;
    assert.equal(restored.currentPlayerId, 1);
    assert.equal(restored.phase, 'Discard');
    assert.equal(next.prompts[0].requestId, request.requestId);
    assert.equal(next.prompts[0].deadline, request.deadline);
    assert.equal(next.sent[0].event, 'game_resume_state');
    assert.equal(g.host.resumeReady(next.id, snapshot.resumeId), false);
    g.oldSocket.answer(request.requestId, false);
    next.answer(request.requestId, true);
    assert.equal(await pending, true);
    assert.deepEqual(g.host.getGameResultData()!.escapedPlayerIds, []);
  } finally { g.host.abort(); }
});

test('explicit room departure forfeits control immediately rather than offering reconnection', async () => {
  const g = await hostFixture();
  try {
    const pending = g.core.drivers.get(0).promptYesNo('原技能选择');
    g.host.handleDisconnect(g.oldSocket.id, true);
    assert.equal(await pending, false);
    assert.equal(g.host.hasReconnectableHumanPlayer(), false);
    assert.equal(g.host.handleReconnect('verified-session', new Socket('too-late') as any), null);
    assert.deepEqual(g.host.getGameResultData()!.escapedPlayerIds, [0]);
  } finally { g.host.abort(); }
});

test('an offline player forfeits only after the recovery window, while expired decisions use defaults', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const g = await hostFixture();
  try {
    const pending = g.core.drivers.get(0).promptYesNo('等待断线玩家');
    g.host.handleDisconnect(g.oldSocket.id);
    t.mock.timers.tick(15_000);
    assert.equal(await pending, false);
    assert.deepEqual(g.host.getGameResultData()!.escapedPlayerIds, []);
    t.mock.timers.tick(GameHost.RECONNECT_GRACE_MS - 15_000);
    assert.equal(g.host.hasReconnectableHumanPlayer(), false);
    assert.deepEqual(g.host.getGameResultData()!.escapedPlayerIds, [0]);
  } finally { g.host.abort(); }
});

test('recovering before the deadline cancels the old forfeiture timer without replacing the remote driver', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const g = await hostFixture();
  try {
    const originalDriver = g.core.drivers.get(0);
    g.host.handleDisconnect(g.oldSocket.id);
    t.mock.timers.tick(10_000);
    const returned = new Socket('returned-before-expiry');
    g.sockets.set(returned.id, returned);
    const snapshot = g.host.handleReconnect('verified-session', returned as any);
    assert.ok(snapshot);
    assert.equal(g.host.resumeReady(returned.id, snapshot.resumeId), true);
    t.mock.timers.tick(GameHost.RECONNECT_GRACE_MS);
    assert.equal(g.host.hasAnyHumanPlayer(), true);
    assert.equal(g.host.getPlayerIdForSocketId(returned.id), 0);
    assert.equal(g.core.drivers.get(0), originalDriver);
    assert.deepEqual(g.host.getGameResultData()!.escapedPlayerIds, []);
    const pending = originalDriver.promptYesNo('恢复后继续操作');
    returned.answer(returned.prompts.at(-1).requestId, true);
    assert.equal(await pending, true);
  } finally { g.host.abort(); }
});

test('shared play requests retain only a validated card ID and are consumed once without moving a hand', async () => {
  const socket = new Socket('shared');
  const state = { id: 0, handCards: [{ id: 11 }] } as any;
  const ctx = { players: [state] } as any;
  const driver = new RemotePlayerDriver(0, socket as any);
  try {
    const pending = driver.promptPlayCard(state, ctx);
    socket.answer(socket.prompts.at(-1).requestId, { sharedCardId: 51, targets: [{ reason: '杀', targetId: 2 }] });
    assert.equal(await pending, -4);
    assert.equal(driver.takeSharedHandCardRequest(), 51);
    assert.equal(driver.takeSharedHandCardRequest(), null);
    assert.deepEqual(state.handCards, [{ id: 11 }]);
    assert.equal(await driver.promptTarget(state, [2], '杀', ctx), 2);
    for (const invalid of [{ sharedCardId: -1 }, { sharedCardId: '51' }, { sharedCardId: 1.5 },
      { sharedCardId: 51, cardIndex: 0 }, { sharedCardId: 51, skillId: 'foo' }, -4, 99]) {
      const next = driver.promptPlayCard(state, ctx);
      socket.answer(socket.prompts.at(-1).requestId, invalid);
      assert.equal(await next, -1);
      assert.equal(driver.takeSharedHandCardRequest(), null);
    }
  } finally { driver.dispose(); }
});

test('human shared selection submits its card ID and target plan without mutating either player hand', async () => {
  const session = new GameSession();
  const self = { id: 0, handCards: [{ id: 11 }] } as any;
  const other = { id: 1, handCards: [{ id: 51 }] } as any;
  const page = { session, getInteractionTimeoutMs: () => 10000, closeHeroInfoPopup() {}, stopPVPCountdown() {}, startPVPCountdown() {},
    clearExpiredInteraction() {}, setAvailablePlaySkills() {}, clearHighlights() {}, highlightPlayableCards() {}, showPrompt() {} };
  const driver = new HumanWebUIDriver(0, page as any, session);
  try {
    let submission: unknown;
    driver.setPVPRespond(result => { submission = driver.takePlayCardSubmission(result); });
    const pending = driver.promptPlayCard(self, { players: [self, other] } as any);
    driver.resolveSharedHandCard(51, [{ reason: '杀', targetId: 2 }]);
    assert.equal(await pending, -4);
    assert.deepEqual(submission, { sharedCardId: 51, targets: [{ reason: '杀', targetId: 2 }], ironChainMode: undefined });
    assert.deepEqual(self.handCards, [{ id: 11 }]);
    assert.deepEqual(other.handCards, [{ id: 51 }]);
  } finally { session.dispose(); }
});

test('a replaced browser connection stops sending while preserving the saved session for intentional recovery', () => {
  const priorStorage = globalThis.sessionStorage;
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key),
  } });
  let disconnected = 0;
  (socketManager as any).socket = { disconnect() { disconnected++; } };
  try {
    socketManager.setToken('same-authenticated-session');
    socketManager.releaseReplacedSession();
    assert.equal(socketManager.token, null);
    assert.equal(socketManager.isConnected, false);
    assert.equal(socketManager.getSavedToken(), 'same-authenticated-session');
    assert.equal(disconnected, 1);
  } finally {
    (socketManager as any).socket = null;
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: priorStorage });
  }
});


test('PVE host wires active magic effects and can resume the final board during settlement', async () => {
  const g = await hostFixture(true);
  try {
    assert.equal(g.core.skillManager.cardEffectManager, g.core.cardEffectManager);
    g.core.flowController.gameOverWinner = '友方阵营';
    const next = new Socket('settlement-socket'); g.sockets.set(next.id, next);
    assert.equal(g.host.handleReconnect('verified-session', next as any), null);
    assert.equal(g.host.handleReconnect('wrong-session', next as any, true), null);
    const snapshot = g.host.handleReconnect('verified-session', next as any, true);
    assert.equal(snapshot.mode, 'pve');
    assert.equal(snapshot.pve.levelId, 1);
    assert.equal(snapshot.yourPlayerId, 0);
    assert.equal(g.host.resumeReady(next.id, snapshot.resumeId), true);
  } finally { g.host.abort(); }
});
