import test from 'node:test';
import assert from 'node:assert/strict';
import { GameHost } from '../server/GameHost';
import { getContentCatalog, installContentCatalog } from '../src/data/heroes';
import type { RoomSlot } from '../server/RoomManager';

test('a PVP match uses the catalog chosen before hero selection even when the global version changes', async () => {
  const original = getContentCatalog();
  const selectedInput = structuredClone(original);
  selectedInput.version = 'a'.repeat(64);
  const selectedVenti = selectedInput.heroes.find(hero => hero.id === 'venti')!;
  selectedVenti.maxHp = 6;
  selectedVenti.skills![0].desc = '选将时固定的技能说明';
  const selected = installContentCatalog(selectedInput);

  const heroes = [undefined, 'shenhe', 'raiden', 'nahida', 'zhongli', 'kazuha', 'ayato', 'lyney'];
  const slots: RoomSlot[] = heroes.map((heroId, index) => ({
    index, heroId, token: null, accountId: null, accountName: null, nickname: null,
    avatar: null, ready: true, isHost: index === 0, connected: false,
  }));
  const io = { sockets: { sockets: new Map() }, to: () => ({ emit() {} }) };
  const host = new GameHost('catalog-version-test', io as any, slots, 8, new Map(), new Map(), undefined, selected);
  try {
    const newerInput = structuredClone(selected);
    newerInput.version = 'b'.repeat(64);
    const newerVenti = newerInput.heroes.find(hero => hero.id === 'venti')!;
    newerVenti.maxHp = 7;
    newerVenti.skills![0].desc = '之后发布的新技能说明';
    installContentCatalog(newerInput);

    await host.initGame(['venti']);
    const players = host.getSanitizedPlayers(0);
    assert.equal(players[0].heroId, 'venti');
    assert.equal(players[0].maxHp, 6);
    assert.equal(host.contentCatalog.version, selected.version);
    assert.equal(host.contentCatalog.heroes.find(hero => hero.id === 'venti')!.skills![0].desc, '选将时固定的技能说明');
    const skills = (host as any).skillManager.getSkills(players[0], { currentPlayerId: 0 });
    assert.ok(skills.some((skill: { description: string }) => skill.description.includes('选将时固定的技能说明')));
    assert.equal(getContentCatalog().version, 'b'.repeat(64));
  } finally {
    host.abort();
    installContentCatalog(original);
  }
});
