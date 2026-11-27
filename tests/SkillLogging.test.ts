import test from 'node:test';
import assert from 'node:assert/strict';
import { announceSkill, logCardConversion } from '../src/core/BattleLog';
import { EventBus } from '../src/core/EventBus';
import { DeckManager } from '../src/core/DeckManager';
import { DamageSystem } from '../src/core/DamageSystem';
import { SkillManager } from '../src/core/skills/SkillManager';
import { VoiceManager } from '../src/audio/VoiceManager';
import { createPlayer } from '../src/core/Player';
import { createCard, getCardDetail } from '../src/core/Card';
import { CARD_DATA } from '../src/data/CardData';
import { ElementType, GameEvent, GenderType, SuitType, type IPlayerDriver } from '../src/core/types';

function setup(heroIds: string[]) {
  const players = heroIds.map((heroId, id) => createPlayer(id, `玩家${id}`, heroId, heroId, GenderType.None, 5));
  const bus = new EventBus();
  const deck = new DeckManager(bus);
  const drivers = new Map(players.map(player => [player.id, {
    promptResponse: async () => null,
    promptYesNo: async () => false,
  } as unknown as IPlayerDriver]));
  const damage = new DamageSystem(deck, bus, drivers, players);
  const skills = new SkillManager(deck, bus, damage, drivers, players);
  damage.skillManager = skills as any;
  const logs: any[] = [];
  const notices: any[] = [];
  bus.on(GameEvent.Log, event => logs.push(event.data));
  bus.on(GameEvent.SkillVoicePlay, event => notices.push(event.data));
  VoiceManager.setEventBus(bus);
  return { players, bus, deck, damage, skills, logs, notices };
}

function card(name = '杀') {
  return createCard(CARD_DATA.find(data => data.Name === name)!);
}

test('skill notices always leave an authoritative chronicle entry, even without a voice asset', t => {
  const game = setup(['no-voice-asset']);
  t.after(() => VoiceManager.setEventBus(null));
  announceSkill(game.bus, game.players[0], '无语音被动');
  assert.deepEqual(game.logs, [{
    message: `${game.players[0].name} 触发了【无语音被动】。`, playerId: 0, skillName: '无语音被动',
  }]);
  assert.deepEqual(game.notices, [{ heroId: 'no-voice-asset', skillName: '无语音被动', playerId: 0 }]);
});

test('public conversion logs name every physical card with its suit and number', t => {
  const game = setup(['nahida']);
  t.after(() => VoiceManager.setEventBus(null));
  const originals = [card('无中生有'), card('火攻')];
  logCardConversion(game.bus, game.players[0], '比喻', originals, '决斗');
  for (const original of originals) assert.ok(game.logs[0].message.includes(getCardDetail(original)));
  assert.ok(game.logs[0].message.includes('【决斗】'));
});

test('Raiden and Itto immunities announce their actual owners only when they intercept', async t => {
  const game = setup(['raiden', 'itto', 'shenhe']);
  t.after(() => VoiceManager.setEventBus(null));
  const [raiden, itto, source] = game.players;
  assert.equal(game.skills.onBeforeSlashTarget(raiden, source).intercepted, true);
  assert.equal(game.skills.onBeforeSlashTarget(source, raiden).intercepted, false);
  assert.equal((await game.skills.onMagicTargeted(itto, card('决斗'))).intercepted, true);
  itto.handCards = Array.from({ length: 5 }, () => card());
  assert.equal((await game.skills.onMagicTargeted(itto, card('决斗'))).intercepted, false);
  assert.deepEqual(game.notices.map(event => [event.playerId, event.skillName]), [[0, '永恒'], [1, '天牛']]);
  assert.equal(game.logs.filter(event => event.skillName).length, 2);
});

test('Hutao damage bonus and first kill healing each announce when the passive resolves', async t => {
  const game = setup(['hutao', 'shenhe']);
  t.after(() => VoiceManager.setEventBus(null));
  const [hutao, target] = game.players;
  hutao.hp = 1;
  game.skills.getData(hutao.id).butterflyActive = true;
  assert.equal((await game.skills.onDealingDamage(hutao, target, 1, card())).data?.damage, 2);
  game.skills.onHutaoKillCheck(hutao, target);
  game.skills.onHutaoKillCheck(hutao, target);
  assert.equal(hutao.hp, 3);
  assert.deepEqual(game.notices.map(event => event.skillName), ['幽蝶', '幽蝶']);
});

test('Dehya mercenary protection announces Dehya instead of the protected player', async t => {
  const game = setup(['dehya', 'shenhe']);
  t.after(() => VoiceManager.setEventBus(null));
  const [dehya, target] = game.players;
  Object.assign(game.skills.getData(dehya.id), { mercenaryActive: true, mercenaryTargetId: target.id });
  assert.equal((await game.skills.onDehyaMercenaryProtect(target, 2)).protect, true);
  assert.equal(dehya.hp, 3);
  assert.equal(target.hp, 5);
  assert.ok(game.logs.some(event => event.playerId === dehya.id && event.skillName === '佣兵'));
  assert.ok(game.notices.some(event => event.playerId === dehya.id && event.skillName === '佣兵'));
});

test('Citlali prediction resolution emits one notice and consumes its prediction', t => {
  const game = setup(['citlali']);
  t.after(() => VoiceManager.setEventBus(null));
  game.players[0].hp = 3;
  game.skills.getData(0)._shamanPrediction = SuitType.Club;
  game.skills.checkCitlaliShamanResult(SuitType.Club);
  game.skills.checkCitlaliShamanResult(SuitType.Club);
  assert.equal(game.players[0].hp, 4);
  assert.equal(game.notices.length, 1);
  assert.equal(game.notices[0].skillName, '萨满');
});

test('damage modifiers announce War and Rose only when their effects apply', async t => {
  const game = setup(['mavuika', 'navia']);
  t.after(() => VoiceManager.setEventBus(null));
  const [source, target] = game.players;
  game.damage.naviaRoseHandler = (_player, ref) => game.skills.naviaRoseDamageLimit(ref);
  const fireSlash = { ...card(), element: ElementType.Pyro };
  await game.damage.applyHpChange(target, -1, fireSlash, source);
  assert.equal(target.hp, 4);
  assert.deepEqual(game.notices.map(event => [event.playerId, event.skillName]), [[0, '战争'], [1, '刺玫']]);
  game.notices.length = 0;
  await game.damage.applyHpChange(target, -1, card(), source);
  assert.equal(target.hp, 3);
  assert.equal(game.notices.length, 0);
});

test('Xiao Goldenwing notice is attached to Xiao, and bard reveals all spent physical cards', async t => {
  const game = setup(['xiao', 'venti']);
  t.after(() => VoiceManager.setEventBus(null));
  const [xiao, venti] = game.players;
  assert.equal((await game.skills.onXiaoGoldenwingSlash(xiao, venti, card())).intercepted, true);
  assert.equal(game.notices[0].playerId, xiao.id);
  const originals = [card(), card('桃')];
  venti.handCards = [...originals];
  assert.equal(game.skills.tryVentiBard(venti, true), true);
  const log = game.logs.find(event => event.message.includes('张原牌'));
  for (const original of originals) assert.ok(log.message.includes(getCardDetail(original)));
  assert.equal(venti.handCards.length, 0);
  assert.ok(originals.every(original => game.deck.discardPile.includes(original)));
});
