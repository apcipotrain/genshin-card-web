import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { EventBus } from '../src/core/EventBus';
import { DeckManager } from '../src/core/DeckManager';
import { DamageSystem } from '../src/core/DamageSystem';
import { SkillManager } from '../src/core/skills/SkillManager';
import { createPlayer } from '../src/core/Player';
import { createCard } from '../src/core/Card';
import { CARD_DATA } from '../src/data/CardData';
import { GenderType, GameEvent, SuitType, type IPlayerDriver } from '../src/core/types';
import { GameSessionCancelled } from '../src/core/GameSession';
import { RemotePlayerDriver } from '../server/RemotePlayerDriver';

function setup(answer: () => Promise<boolean>) {
  const player = createPlayer(0, '芙宁娜', 'furina', '芙宁娜', GenderType.Female, 5);
  player.hp = 4;
  const bus = new EventBus();
  const deck = new DeckManager(bus);
  const driver = { promptYesNo: answer } as unknown as IPlayerDriver;
  const drivers = new Map([[0, driver]]);
  const damage = new DamageSystem(deck, bus, drivers, [player]);
  const skills = new SkillManager(deck, bus, damage, drivers, [player]);
  damage.skillManager = skills as any;
  const events: { type: GameEvent; data: any }[] = [];
  for (const type of [GameEvent.Log, GameEvent.JudgeResult, GameEvent.SkillVoicePlay, GameEvent.HpChanged]) bus.on(type, event => events.push(event));
  const black = { ...createCard(CARD_DATA.find(c => c.Name === '杀')!), suit: SuitType.Club };
  const red = { ...createCard(CARD_DATA.find(c => c.Name === '闪')!), suit: SuitType.Heart };
  deck.drawPile = [black, red];
  return { player, bus, deck, damage, skills, events, black, red };
}

test('Furina may refuse Sing after damage: one question, no judgement, draw, recovery or activation', async () => {
  let questions = 0;
  const g = setup(async () => { questions++; return false; });
  await g.damage.applyHpChange(g.player, -1);
  assert.equal(questions, 1, 'one HP change must not also trigger through the damage hook');
  assert.equal(g.player.hp, 3);
  assert.deepEqual(g.deck.drawPile, [g.black, g.red]);
  assert.deepEqual(g.player.handCards, []);
  assert.equal(g.events.filter(event => event.type === GameEvent.JudgeResult || event.type === GameEvent.SkillVoicePlay).length, 0);
  assert.equal(Boolean(g.skills.getData(0).singLock), false);
});

test('accepted black Sing recovers once, gives the judgement card once and cannot trigger itself', async () => {
  let questions = 0;
  const g = setup(async () => { questions++; return true; });
  await g.damage.applyHpChange(g.player, -1);
  assert.equal(questions, 1);
  assert.equal(g.player.hp, 4);
  assert.deepEqual(g.player.handCards, [g.black]);
  assert.deepEqual(g.deck.drawPile, [g.red]);
  assert.equal(g.events.filter(event => event.type === GameEvent.JudgeResult).length, 1);
  assert.equal(g.events.filter(event => event.type === GameEvent.SkillVoicePlay && event.data.skillName === '歌颂').length, 1);
  assert.equal(g.events.filter(event => event.type === GameEvent.SkillVoicePlay && event.data.skillName === '正义').length, 1);
  assert.deepEqual(g.events.filter(event => event.type === GameEvent.HpChanged).map(event => event.data.newHp), [3, 4]);
});

test('accepted red Sing discards the judgement without invoking Justice', async () => {
  const g = setup(async () => true);
  g.deck.drawPile = [g.red, g.black];
  await g.damage.applyHpChange(g.player, 1);
  assert.equal(g.player.hp, 5);
  assert.deepEqual(g.player.handCards, []);
  assert.deepEqual(g.deck.discardPile, [g.red]);
  assert.deepEqual(g.deck.drawPile, [g.black]);
  assert.equal(g.events.filter(event => event.type === GameEvent.SkillVoicePlay && event.data.skillName === '正义').length, 0);
});

test('Sing can be refused after HP loss or recovery and is not offered for an unchanged HP total', async () => {
  let questions = 0;
  const g = setup(async () => { questions++; return false; });
  await g.damage.applyHealthLoss(g.player, 1);
  await g.damage.applyHpChange(g.player, 2);
  await g.damage.applyHpChange(g.player, 1);
  assert.equal(questions, 2);
  assert.deepEqual(g.deck.drawPile, [g.black, g.red]);
});

test('cancelling a Sing prompt releases its lock and leaves the judgement untouched', async () => {
  let reject = true;
  const g = setup(async () => { if (reject) throw new GameSessionCancelled(); return true; });
  await assert.rejects(g.skills.onHpChanged(g.player, -1), GameSessionCancelled);
  assert.equal(Boolean(g.skills.getData(0).singLock), false);
  assert.deepEqual(g.deck.drawPile, [g.black, g.red]);
  reject = false;
  await g.skills.onHpChanged(g.player, -1);
  assert.deepEqual(g.player.handCards, [g.black]);
});

test('PVP leaves HP resolution awaiting the optional skill decision and decline consumes no judgement', async () => {
  class Socket extends EventEmitter {
    prompt: any;
    override emit(name: string, ...args: any[]) { if (name === 'prompt') this.prompt = args[0]; return super.emit(name, ...args); }
  }
  const socket = new Socket();
  const remote = new RemotePlayerDriver(0, socket as any);
  const g = setup(question => remote.promptYesNo(question));
  try {
    let resolved = false;
    const pending = g.damage.applyHpChange(g.player, -1).then(() => { resolved = true; });
    for (let i = 0; i < 30 && !socket.prompt; i++) await new Promise<void>(done => setImmediate(done));
    assert.equal(socket.prompt.type, 'yesNo');
    assert.match(socket.prompt.data.question, /歌颂/);
    assert.equal(resolved, false);
    assert.deepEqual(g.deck.drawPile, [g.black, g.red]);
    socket.emit('prompt_response', { requestId: socket.prompt.requestId, result: false });
    await pending;
    assert.equal(resolved, true);
    assert.deepEqual(g.deck.drawPile, [g.black, g.red]);
  } finally { remote.dispose(); }
});
