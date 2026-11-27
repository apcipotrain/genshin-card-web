import test from 'node:test';
import assert from 'node:assert/strict';
import { EventBus } from '../src/core/EventBus';
import { DeckManager } from '../src/core/DeckManager';
import { DamageSystem } from '../src/core/DamageSystem';
import { EquipEffectManager } from '../src/core/EquipEffectManager';
import { CardEffectManager } from '../src/core/CardEffectManager';
import { SkillManager } from '../src/core/skills/SkillManager';
import { createPlayer } from '../src/core/Player';
import { createCard, getCardDetail } from '../src/core/Card';
import { CARD_DATA } from '../src/data/CardData';
import { GenderType, GameEvent, SuitType, type IPlayerDriver } from '../src/core/types';

function setup(heroId: string) {
  const player = createPlayer(0, '玩家', heroId, heroId, GenderType.None, 5);
  const target = createPlayer(1, '目标', 'jean', '琴', GenderType.Female, 6);
  const players = [player, target];
  const driver = {
    promptTarget: async () => target.id,
    promptResponse: async () => null,
    promptYesNo: async () => false,
    promptMetaphor: async () => '无中生有',
  } as unknown as IPlayerDriver;
  const drivers = new Map(players.map(p => [p.id, driver]));
  const bus = new EventBus();
  const logs: string[] = [];
  bus.on(GameEvent.Log, e => logs.push(String(e.data.message)));
  const deck = new DeckManager(bus);
  const damage = new DamageSystem(deck, bus, drivers, players);
  const equip = new EquipEffectManager(deck, bus, damage, drivers, players);
  const effects = new CardEffectManager(deck, bus, damage, equip, drivers, players);
  const skills = new SkillManager(deck, bus, damage, drivers, players);
  damage.skillManager = skills as any;
  effects.skillManager = skills as any;
  skills.cardEffectManager = effects;
  const ctx = { players, roundCount: 1, currentTurn: 1, currentPlayerId: 0,
    gameOverWinner: null, drawPileCount: 0, discardPileCount: 0 };
  return { player, target, driver, drivers, bus, logs, deck, damage, equip, effects, skills, ctx };
}

let id = 10000;
function card(name: string, suit = SuitType.Club, number = 12) {
  return { ...createCard(CARD_DATA.find(c => c.Name === name)!), id: id++, suit, number };
}

test('Clorinde converted duel logs the physical suit, rank and original name', async () => {
  const g = setup('clorinde');
  g.deck.drawPile = [card('闪', SuitType.Heart, 3)];
  assert.equal(await g.skills.executeActiveSkill(g.player, 'clorinde_duel', g.ctx), true);
  const physical = card('闪', SuitType.Spade, 12);
  assert.equal(await g.effects.handleActivePlay(physical, g.player), true);
  assert.ok(g.logs.some(log => log.includes(getCardDetail(physical)) && log.includes('当作【决斗】')));
  assert.ok(g.logs.some(log => log.includes('触发了【决斗】')));
  assert.equal(physical.name, '闪');
  assert.equal(physical.isVirtual, false);
});

test('cancelling a converted duel target does not announce a conversion', async () => {
  const g = setup('clorinde');
  Object.assign(g.skills.getData(0), { clorindeDuelUsed: true, clorindeDuelValue: 1 });
  g.driver.promptTarget = async () => null;
  assert.equal(await g.effects.handleActivePlay(card('闪'), g.player), false);
  assert.equal(g.logs.some(log => log.includes('当作【决斗】') || log.includes('触发了【决斗】')), false);
});

test('Nilou active slash and response dodge log the physical card and effective role', async () => {
  const g = setup('nilou');
  g.skills.getData(0).nilouStance = '水月';
  const red = card('桃', SuitType.Diamond, 7);
  assert.equal(await g.effects.handleActivePlay(red, g.player), true);
  assert.ok(g.logs.some(log => log.includes(getCardDetail(red)) && log.includes('当作【杀】')));
  g.skills.getData(0).nilouStance = '水环';
  const black = card('桃', SuitType.Club, 2);
  g.player.handCards = [black];
  g.driver.promptResponse = async () => black;
  assert.equal(await g.damage.askForResponse(g.player, '闪', null, null, g.driver), black);
  assert.ok(g.logs.some(log => log.includes(getCardDetail(black)) && log.includes('当作【闪】')));
  assert.ok(g.logs.some(log => log.includes('触发了【水环】')));
});

test('face-down knowledge and wine markers reveal originals only when consumed', () => {
  for (const [hero, field, method] of [
    ['alhaitham', 'knowledgeCards', 'useAlhaithamKnowledge'],
    ['kaeya', 'kayeaMarkers', 'kaeyaUseMarkerWine'],
    ['diluc', 'dilucMarkers', 'dilucUseMarkerWine'],
  ]) {
    const g = setup(hero);
    const physical = card('闪', SuitType.Diamond, 13);
    g.skills.getData(0)[field] = [physical];
    assert.deepEqual(g.logs, []);
    assert.equal((g.skills as any)[method](g.player), true);
    assert.ok(g.logs.some(log => log.includes(getCardDetail(physical))));
    assert.deepEqual(g.deck.discardPile, [physical]);
  }
});

test('Nahida metaphor logs every original physical card', async () => {
  const g = setup('nahida');
  const originals = [card('无中生有'), card('过河拆桥', SuitType.Heart, 5)];
  g.player.handCards = [...originals];
  g.skills.cardEffectManager = { executeMagicByName: async () => true, handleActivePlay: async () => true };
  assert.equal(await g.skills.executeActiveSkill(g.player, 'nahida_metaphor', g.ctx), true);
  assert.ok(g.logs.some(log => originals.every(c => log.includes(getCardDetail(c))) && log.includes('【无中生有】')));
});

test('Zhangba response transformation logs both physical originals', () => {
  const g = setup('jean');
  const originals = [card('闪'), card('桃', SuitType.Diamond, 4)];
  g.player.handCards = [...originals];
  g.player.equipZone.Weapon = card('丈八蛇矛');
  assert.ok(g.equip.tryZhanBaTransform(g.player));
  assert.ok(g.logs.some(log => originals.every(c => log.includes(getCardDetail(c))) && log.includes('【杀】')));
});
