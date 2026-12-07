import test from 'node:test';
import assert from 'node:assert/strict';
import { socketManager } from '../src/network/SocketManager';
import { getPVEStarRecords, syncPVEStarsFromServer } from '../src/data/PVELevels';
import { GamePage } from '../src/ui/GamePage';

test('PVE display progress belongs to the authenticated account, including empty accounts and logout', () => {
  const account = socketManager.account;
  try {
    socketManager.setAccount({ id: 'first', name: 'first', pveStars: { 1: 3 } });
    assert.deepEqual(getPVEStarRecords(), { 1: 3 });
    const view = getPVEStarRecords();
    view[2] = 3;
    assert.deepEqual(getPVEStarRecords(), { 1: 3 });
    socketManager.setAccount({ id: 'second', name: 'second', pveStars: {} });
    assert.deepEqual(getPVEStarRecords(), {});
    syncPVEStarsFromServer({ 2: 2, 3: 9 });
    assert.deepEqual(getPVEStarRecords(), { 2: 2 });
    socketManager.setAccount(null);
    assert.deepEqual(getPVEStarRecords(), {});
  } finally { socketManager.setAccount(account); }
});

test('PVE completion displays server stars and updates only confirmed account totals', t => {
  const previous = socketManager.account;
  socketManager.setAccount({ id: 'player', name: 'player', exp: 90, level: 1, pveStars: {} });
  const page = Object.create(GamePage.prototype) as any;
  page.pvpMyPlayerId = 0;
  page.players = [];
  page.finishBattle = () => {};
  page.renderBattlefield = () => {};
  page.cleanupPVPListeners = () => {};
  page.session = { setTimeout: (callback: () => void) => callback() };
  let shown: any;
  page.showResultModal = (_winner: string, result: any) => { shown = result; };
  const send = t.mock.method(socketManager, 'emitWithAck');
  try {
    page.handlePVPGameOver({ mode: 'pve', winner: '友方阵营', stars: 2, pveStars: { 1: 2 },
      expByPlayerId: { 0: { totalExp: 110, newLevel: 2, baseExp: 20, bonusExp: 0 } } });
    assert.equal(socketManager.account?.exp, 110);
    assert.equal(socketManager.account?.level, 2);
    assert.equal(socketManager.account?.currentLevelExp, 10);
    assert.deepEqual(getPVEStarRecords(), { 1: 2 });
    assert.equal(shown.stars, 2);
    assert.equal(send.mock.callCount(), 0, 'the browser never reports its own reward');
    page.handlePVPGameOver({ mode: 'pve', winner: '友方阵营', stars: 3, settlementPending: true });
    assert.equal(shown.settlementPending, true);
    assert.equal(socketManager.account?.exp, 110);
    assert.deepEqual(getPVEStarRecords(), { 1: 2 }, 'pending progress is not a persisted star record');
  } finally { socketManager.setAccount(previous); }
});
