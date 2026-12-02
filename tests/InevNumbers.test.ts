import test from 'node:test';
import assert from 'node:assert/strict';
import { EventBus } from '../src/core/EventBus';
import { DeckManager } from '../src/core/DeckManager';
import { DamageSystem } from '../src/core/DamageSystem';
import { EquipEffectManager } from '../src/core/EquipEffectManager';
import { CardEffectManager } from '../src/core/CardEffectManager';
import { GameFlowController } from '../src/core/GameFlowController';
import { SkillManager } from '../src/core/skills/SkillManager';
import { createPlayer } from '../src/core/Player';
import { createCard } from '../src/core/Card';
import { CARD_DATA } from '../src/data/CardData';
import { GenderType, GameEvent, RoleType, SuitType, type IPlayerDriver } from '../src/core/types';

let id = 91_000;
function card(number: number, name = '杀', suit = SuitType.Spade) {
  return { ...createCard(CARD_DATA.find(c => c.Name === name)!), id: id++, number, suit };
}
function game(hero: string, other = 'inev') {
  const players = [hero, other].map((h, i) => createPlayer(i, h, h, h, GenderType.None, 5));
  players[0].role = RoleType.Monarch; players[1].role = RoleType.Rebel;
  const bus = new EventBus(), deck = new DeckManager(bus);
  const drivers = new Map(players.map(p => [p.id, { promptYesNo: async () => false, promptTarget: async () => 1, promptResponse: async () => null, promptNullification: async () => false } as unknown as IPlayerDriver]));
  const damage = new DamageSystem(deck, bus, drivers, players);
  const equip = new EquipEffectManager(deck, bus, damage, drivers, players);
  const effects = new CardEffectManager(deck, bus, damage, equip, drivers, players);
  const skills = new SkillManager(deck, bus, damage, drivers, players);
  damage.skillManager = skills as any; effects.skillManager = skills as any;
  const flow = new GameFlowController(players, deck, bus, effects, damage, equip, drivers);
  flow.skillManager = skills as any;
  const logs: string[] = [];
  bus.on(GameEvent.Log, event => logs.push(String(event.data.message)));
  return { players, deck, skills, flow, bus, logs, ctx: () => flow.buildContext(0) };
}

test('effective numbers belong to the current owner and never rewrite the physical card', () => {
  const g = game('ayato');
  for (const number of [1, 10, 11, 12, 13]) {
    const held = card(number);
    assert.equal(g.skills.getEffectiveCardNumber(g.players[0], held), number);
    assert.equal(g.skills.getEffectiveCardNumber(g.players[1], held), number % 11);
    assert.equal(g.skills.getEffectiveCardNumber(undefined, held), number);
    assert.equal(held.number, number);
  }
});

test('Ayato keeps his own J while Inev compares her K as 2', async () => {
  const g = game('ayato');
  const own = card(11), theirs = card(13);
  g.players[0].handCards = [own]; g.players[1].handCards = [theirs];
  assert.equal(await g.skills.ayatoHead(g.players[0], g.ctx()), true);
  assert.equal(Boolean(g.skills.getData(0).ayatoMultiTarget), false, '11 versus 2 has a difference of 9');
  assert.deepEqual(g.players[0].handCards, [own, theirs]);
  assert.equal(theirs.number, 13);
  assert.ok(g.logs.some(line => line.includes('机娘') && line.includes('原点数 13') && line.includes('有效点数 2')));
});

test('ordinary compare participants choose and compare raw points instead of being reduced modulo 11', async () => {
  const g = game('ayato', 'jean');
  const lower = card(10), king = card(13), other = card(9);
  g.players[0].handCards = [lower, king]; g.players[1].handCards = [other];
  await g.skills.ayatoHead(g.players[0], g.ctx());
  assert.equal(Boolean(g.skills.getData(0).ayatoMultiTarget), false, '13 versus 9 has a difference of 4');
  assert.deepEqual(g.players[0].handCards, [lower, king, other]);
  assert.ok(g.logs.every(line => !line.includes('机娘')));
});

test('Mercenary compares Inev effective points and leaves discarded physical points unchanged', async () => {
  const g = game('dehya');
  const own = card(11), theirs = card(13), remaining = card(5);
  g.players[0].handCards = [own]; g.players[1].handCards = [remaining, theirs];
  assert.equal(await g.skills.dehyaMercenary(g.players[0], g.ctx()), true);
  assert.equal(g.skills.getData(0).mercenaryActive, true, 'Dehya 11 beats Inev 2');
  assert.deepEqual(g.players[0].handCards, [remaining]);
  assert.equal(g.deck.discardPile.find(c => c.id === theirs.id)?.number, 13);
});

test('lightning judgement uses the judged character effective number and preserves the public original card', async () => {
  const g = game('inev', 'jean');
  const target = g.players[0], lightning = card(1, '闪电'), king = card(13);
  target.judgeZone = [lightning]; g.deck.drawPile = [king];
  const results: any[] = [];
  g.bus.on(GameEvent.JudgeResult, event => results.push(event.data));
  await g.flow.executeSingleCardJudge(lightning, target, 0);
  assert.equal(target.hp, 2, 'Inev K is 2 and is hit by spade 2–9 lightning');
  assert.equal(results[0].number, 13);
  assert.equal(results[0].effectiveNumber, 2);
  assert.equal(results[0].triggered, true);
  assert.ok(g.deck.discardPile.includes(king));
  assert.equal(king.number, 13);
});

test('J, Q and K lightning checks distinguish Inev from other owners and unowned deck cards', () => {
  const g = game('inev', 'jean');
  for (const number of [11, 12, 13]) {
    assert.equal(g.flow.checkJudgeEffect('闪电', card(number), g.players[0]), number === 13);
    assert.equal(g.flow.checkJudgeEffect('闪电', card(number), g.players[1]), false);
    assert.equal(g.flow.checkJudgeEffect('闪电', card(number)), false);
  }
  assert.equal(g.flow.checkJudgeEffect('闪电', card(13, '杀', SuitType.Heart), g.players[0]), false);
});

test('disabling character skills also disables Inev numerical conversion', () => {
  const g = game('inev');
  (g.skills as any)._clorindeTroupeActive = true;
  assert.equal(g.skills.getEffectiveCardNumber(g.players[0], card(13)), 13);
});
