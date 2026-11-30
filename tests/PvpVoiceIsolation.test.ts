import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { GameHost } from '../server/GameHost';
import type { RoomSlot } from '../server/RoomManager';
import { VoiceManager } from '../src/audio/VoiceManager';
import { createCard } from '../src/core/Card';
import { GameEvent, EquipmentType, type GameEventData, type IPlayerDriver } from '../src/core/types';
import { CARD_DATA } from '../src/data/CardData';
import { getContentCatalog } from '../src/data/heroes';

function card(name: string) {
  return createCard(CARD_DATA.find(value => value.Name === name)!);
}

async function room(id: string) {
  const socket = new EventEmitter();
  const events: GameEventData[] = [];
  const io = {
    sockets: { sockets: new Map([[id, socket]]) },
    to(socketId: string) {
      assert.equal(socketId, id);
      return { emit(name: string, value: GameEventData) { if (name === 'game_event') events.push(value); } };
    },
  };
  const slots: RoomSlot[] = ['raiden', 'shenhe'].map((heroId, index) => ({
    index, heroId, token: index === 0 ? id : null, accountId: null, accountName: null,
    nickname: null, avatar: null, ready: true, isHost: index === 0, connected: index === 0,
  }));
  const host = new GameHost(id, io as any, slots, 1, new Map(), new Map([[id, id]]), undefined, getContentCatalog());
  await host.initGame([]);
  const core = host as any;
  const driver = {
    promptResponse: async () => null,
    promptNullification: async () => false,
    promptYesNo: async () => false,
  } as unknown as IPlayerDriver;
  for (const player of core.players) core.drivers.set(player.id, { ...driver });
  return { host, core, events, ofType: (type: GameEvent) => events.filter(event => event.type === type) };
}

test('shared database VM keeps PVP skill notices, logs and active card voices inside their own rooms', async () => {
  const a = await room('voice-room-a');
  const b = await room('voice-room-b');
  try {
    assert.equal(a.host.contentCatalog, b.host.contentCatalog, 'both hosts share the cached catalog and VM');
    for (const game of [a, b, a]) {
      const [source, target] = game.core.players;
      assert.equal(game.core.skillManager.onBeforeSlashTarget(source, target).intercepted, true);
      source.hp = source.maxHp - 1;
      const peach = card('桃');
      source.handCards = [peach];
      assert.equal(await game.core.cardEffectManager.handleActivePlay(peach, source), true);
    }
    assert.deepEqual(a.ofType(GameEvent.SkillVoicePlay).map(event => event.data.skillName), ['永恒', '永恒']);
    assert.deepEqual(b.ofType(GameEvent.SkillVoicePlay).map(event => event.data.skillName), ['永恒']);
    assert.equal(a.ofType(GameEvent.Log).filter(event => event.data.skillName === '永恒').length, 2);
    assert.equal(b.ofType(GameEvent.Log).filter(event => event.data.skillName === '永恒').length, 1);
    assert.deepEqual(a.ofType(GameEvent.CardVoicePlay).map(event => event.data.cardName), ['桃', '桃']);
    assert.deepEqual(b.ofType(GameEvent.CardVoicePlay).map(event => event.data.cardName), ['桃']);
    assert.ok(a.ofType(GameEvent.Log).some(event => String(event.data.message).includes('桃')));
    assert.ok(b.ofType(GameEvent.Log).some(event => String(event.data.message).includes('桃')));

    a.host.abort();
    const previousA = a.events.length;
    b.core.skillManager.onBeforeSlashTarget(b.core.players[0], b.core.players[1]);
    assert.equal(a.events.length, previousA, 'ending one room cannot redirect another room into it');
    assert.equal(b.ofType(GameEvent.SkillVoicePlay).length, 2);

    const previousB = b.events.length;
    VoiceManager.getInstance().playSkillVoice('lyney', '魔术', 0);
    VoiceManager.getInstance().playCardVoice('male', '杀');
    assert.equal(a.events.length, previousA);
    assert.equal(b.events.length, previousB, 'server calls without a bus must not broadcast into any room');
  } finally {
    a.host.abort();
    b.host.abort();
  }
});

test('a response awaiting input stays with its original room when another PVP room starts', async () => {
  const a = await room('pending-voice-room-a');
  let b: Awaited<ReturnType<typeof room>> | undefined;
  try {
    const target = a.core.players[1];
    const dodge = card('闪');
    target.handCards = [dodge];
    let answer!: () => void;
    const pendingAnswer = new Promise<void>(resolve => { answer = resolve; });
    let entered!: () => void;
    const promptEntered = new Promise<void>(resolve => { entered = resolve; });
    const driver = a.core.drivers.get(target.id);
    driver.promptResponse = async () => { entered(); await pendingAnswer; return dodge; };
    const pending = a.core.damageSystem.askForResponse(target, '闪', null, null, driver);
    await promptEntered;
    b = await room('pending-voice-room-b');
    answer();
    assert.equal(await pending, dodge);
    assert.deepEqual(a.ofType(GameEvent.CardVoicePlay).map(event => event.data.cardName), ['闪']);
    assert.equal(a.ofType(GameEvent.CardResponded).length, 1);
    assert.ok(a.ofType(GameEvent.Log).some(event => String(event.data.message).includes('打出了【闪】')));
    assert.equal(b.ofType(GameEvent.CardVoicePlay).length, 0);
    assert.equal(b.ofType(GameEvent.CardResponded).length, 0);
  } finally {
    a.host.abort();
    b?.host.abort();
  }
});

test('nullification and synthesized response IR branches broadcast card voices only to their own PVP room', async () => {
  const a = await room('special-voice-room-a');
  const b = await room('special-voice-room-b');
  try {
    const [source, responder] = a.core.players;
    responder.handCards = [card('无懈可击')];
    a.core.drivers.get(responder.id).promptNullification = async () => true;
    assert.equal(await a.core.cardEffectManager.askForNullificationStack(responder, source, true, card('决斗')), false);
    responder.equipZone[EquipmentType.Weapon] = card('丈八蛇矛');
    responder.handCards = [card('桃'), card('闪')];
    const slash = { ...card('杀'), isVirtual: true };
    a.core.damageSystem.zhanBaHandler = () => slash;
    const driver = a.core.drivers.get(responder.id);
    assert.equal(await a.core.damageSystem.askForResponse(responder, '杀', null, source, driver), slash);
    assert.deepEqual(a.ofType(GameEvent.CardVoicePlay).map(event => event.data.cardName), ['无懈可击', '杀']);
    assert.deepEqual(a.ofType(GameEvent.CardResponded).map(event => event.data.cardName), ['无懈可击', '杀']);
    assert.equal(b.ofType(GameEvent.CardVoicePlay).length, 0);
    assert.equal(b.ofType(GameEvent.CardResponded).length, 0);
    assert.equal(b.ofType(GameEvent.Log).length, 0);
  } finally {
    a.host.abort();
    b.host.abort();
  }
});

test('browser calls with a game bus retain the shared audio settings instance', () => {
  // A fresh process keeps this browser fixture separate from the server singleton above.
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { EventBus } from './src/core/EventBus.ts';
    import { VoiceManager } from './src/audio/VoiceManager.ts';
    globalThis.window = {};
    globalThis.document = {};
    const shared = VoiceManager.getInstance();
    shared.setEnabled(false);
    shared.setVolume(0.25);
    for (const bus of [new EventBus(), new EventBus()]) {
      const voice = VoiceManager.getInstance(bus);
      assert.equal(voice, shared);
      assert.equal(voice.isEnabled, false);
      assert.equal(voice.getVolume(), 0.25);
    }
  `], { cwd: process.cwd(), encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr || String(result.error ?? 'browser fixture failed'));
});
