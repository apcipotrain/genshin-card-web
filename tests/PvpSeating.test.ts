import test from 'node:test';
import assert from 'node:assert/strict';
import { arrangePvpSeats } from '../server/PvpSeating';
import { GameHost } from '../server/GameHost';
import { RoleType } from '../src/core/types';
import type { RoomSlot } from '../server/RoomManager';

function makeSlots(humans = [0]): RoomSlot[] {
  const heroes = ['venti', 'shenhe', 'raiden', 'nahida', 'zhongli', 'kazuha', 'ayato', 'lyney'];
  return heroes.map((heroId, index) => ({
    index, heroId, token: humans.includes(index) ? `token-${index}` : null,
    accountId: humans.includes(index) ? `account-${index}` : null,
    accountName: humans.includes(index) ? `玩家${index}` : null,
    nickname: null, avatar: null, ready: true, isHost: index === 0, connected: humans.includes(index),
  }));
}

function makeHost(slots: RoomSlot[], monarchSlotIndex: number) {
  const io = { sockets: { sockets: new Map() }, to: () => ({ emit() {} }) };
  const real = slots.filter(slot => slot.token !== null);
  const accounts = new Map(real.map(slot => [slot.token!, {
    id: slot.accountId!, name: slot.accountName!, nickname: `昵称${slot.index}`,
  } as any]));
  const sockets = new Map(real.map(slot => [slot.token!, `socket-${slot.index}`]));
  return new GameHost('seat-test', io as any, slots, 8 - real.length, accounts, sockets, monarchSlotIndex);
}

test('one human with seven AI can draw every non-monarch seat', () => {
  const slots = makeSlots();
  const snapshot = JSON.stringify(slots);
  const drawnSeats = new Set<number>();
  for (let desiredIndex = 0; desiredIndex < 7; desiredIndex++) {
    let remaining = 6;
    const seats = arrangePvpSeats(slots, 4, () => {
      // Move the human from the front of the non-monarch pool to each possible seat.
      const random = desiredIndex !== 0 && remaining === desiredIndex ? 0 : 1 - Number.EPSILON;
      remaining--;
      return random;
    });
    assert.equal(seats[0], slots[4]);
    const humanIndex = seats.findIndex(slot => slot.token === 'token-0');
    assert.equal(humanIndex, desiredIndex + 1);
    drawnSeats.add(humanIndex + 1);
    assert.equal(new Set(seats).size, 8);
    assert.ok(slots.every(slot => seats.includes(slot)));
  }
  assert.deepEqual([...drawnSeats], [2, 3, 4, 5, 6, 7, 8]);
  assert.equal(JSON.stringify(slots), snapshot);
});

test('the selected human monarch stays in seat one', t => {
  t.mock.method(Math, 'random', () => 0);
  const host = makeHost(makeSlots(), 0);
  host.setMonarchPlayerId(0);
  assert.equal(host.getPlayerIdForSocketId('socket-0'), 0);
  assert.equal(host.getPlayerIdBySlotIndex(0), 0);
  const players = host.getSanitizedPlayers(0);
  assert.equal(players[0].role, RoleType.Monarch);
  assert.equal(players[0].heroId, 'venti');
});

test('randomized seats retain heroes, accounts, socket owners and the original room-slot mapping', t => {
  t.mock.method(Math, 'random', () => 0);
  const slots = makeSlots([0, 2, 6]);
  const snapshot = JSON.stringify(slots);
  const host = makeHost(slots, 4);
  host.setMonarchPlayerId(4);
  assert.equal(host.getPlayerIdBySlotIndex(4), 0);
  assert.equal(host.getMonarchRegion(), '璃月');
  assert.deepEqual(host.getPlayerIds(), [0, 1, 2, 3, 4, 5, 6, 7]);
  for (const slot of slots) {
    const playerId = host.getPlayerIdBySlotIndex(slot.index)!;
    const players = host.getSanitizedPlayers(playerId);
    assert.equal(players[playerId].id, playerId);
    assert.equal(players[playerId].heroId, slot.heroId);
    if (slot.token) {
      assert.equal(host.getPlayerIdForSocketId(`socket-${slot.index}`), playerId);
      assert.equal(players[playerId].playerName, `昵称${slot.index}`);
      const owner = (host as any).playerSlotMap.get(playerId);
      assert.equal(owner.token, slot.token);
      assert.equal(owner.account.id, slot.accountId);
      assert.equal(owner.slotIndex, slot.index);
    }
  }
  assert.notEqual(host.getPlayerIdForSocketId('socket-0'), 1);
  assert.equal(JSON.stringify(slots), snapshot);
});
