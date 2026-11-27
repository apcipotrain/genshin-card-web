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
import { createCard, createVirtualCard } from '../src/core/Card';
import { GamePage } from '../src/ui/GamePage';
import { AIDriver } from '../src/ai/AIDriver';
import { CARD_DATA } from '../src/data/CardData';
import { CardType, GenderType, GameEvent, SuitType, type IPlayerDriver } from '../src/core/types';

let nextId = 40000;
const card = (name = '杀', suit = SuitType.Club) =>
  ({ ...createCard(CARD_DATA.find(c => c.Name === name)!), id: nextId++, suit });

function setup(heroIds: string[]) {
  const players = heroIds.map((hero, id) => createPlayer(id, `玩家${id}`, hero, hero, GenderType.None, 5));
  const drivers = new Map(players.map(p => [p.id, {
    promptSelectCard: async () => 0,
    promptTarget: async (_state: unknown, targets: number[]) => targets[0] ?? null,
    promptResponse: async () => null,
    promptMagicGuess: async () => true,
    promptYesNo: async () => true,
  } as unknown as IPlayerDriver]));
  const bus = new EventBus();
  const deck = new DeckManager(bus);
  const damage = new DamageSystem(deck, bus, drivers, players);
  const equip = new EquipEffectManager(deck, bus, damage, drivers, players);
  const effects = new CardEffectManager(deck, bus, damage, equip, drivers, players);
  const skills = new SkillManager(deck, bus, damage, drivers, players);
  effects.skillManager = skills as any;
  damage.skillManager = skills as any;
  skills.cardEffectManager = effects;
  const flow = new GameFlowController(players, deck, bus, effects, damage, equip, drivers);
  flow.skillManager = skills as any;
  const ctx = (playerId: number) => (flow as any).buildContext(playerId);
  return { players, drivers, bus, deck, damage, equip, effects, skills, flow, ctx };
}

test('Lyney guesses start after the caster and wrap around the actual PVE seating order', async () => {
  const g = setup(['jean', 'lyney', 'shenhe', 'kazuha', 'ayato']);
  const caster = g.players[1];
  caster.handCards = [card()];
  g.players[2].isDead = true;
  (g.flow as any).pveTurnOrder = [0, 3, 1, 4, 2];
  const guesses: number[] = [];
  for (const [id, driver] of g.drivers) {
    (driver as any).promptMagicGuess = async () => { guesses.push(id); return true; };
  }
  assert.deepEqual(g.ctx(caster.id).turnOrder, [0, 3, 1, 4, 2]);
  assert.equal(await g.skills.executeActiveSkill(caster, 'lyney_magic', g.ctx(caster.id)), true);
  assert.deepEqual(guesses, [4, 0, 3]);
});

test('Lyney at a non-human PVP seat starts with the next seat rather than player zero', async () => {
  const g = setup(['jean', 'shenhe', 'lyney', 'ayato']);
  const caster = g.players[2];
  caster.handCards = [card()];
  const guesses: number[] = [];
  for (const [id, driver] of g.drivers) {
    (driver as any).promptMagicGuess = async () => { guesses.push(id); return true; };
  }
  assert.equal(await g.skills.executeActiveSkill(caster, 'lyney_magic', g.ctx(caster.id)), true);
  assert.deepEqual(guesses, [3, 0, 1]);
});

test('Xiao club seal survives other turns and expires only at his own next turn', async () => {
  const g = setup(['xiao', 'jean', 'shenhe']);
  const xiao = g.players[0];
  const clubs = [card('杀'), card('闪')];
  xiao.handCards = [...clubs, card('桃', SuitType.Heart)];
  await g.skills.onPlayPhaseStart(xiao, g.ctx(xiao.id));
  assert.equal(g.skills.isSuitSealed(SuitType.Club), true);
  assert.deepEqual(g.deck.discardPile, clubs);
  g.skills.resetTurnFlags(1);
  g.skills.resetTurnFlags(2);
  assert.equal(g.skills.isSuitSealed(SuitType.Club), true);
  assert.deepEqual(g.ctx(1).sealedSuits, [SuitType.Club]);
  assert.equal(await g.effects.handleActivePlay(card('无中生有'), g.players[1]), false);
  g.skills.resetTurnFlags(0);
  assert.equal(g.skills.isSuitSealed(SuitType.Club), false);
  assert.equal(g.skills.getData(0).gameSealedSuits.Club, true);
});

test('several Xiao seals expire independently and dead owners no longer impose a seal', () => {
  const g = setup(['xiao', 'xiao', 'jean']);
  g.skills.getData(0).sealedSuits = { Club: true };
  g.skills.getData(1).sealedSuits = { Heart: true };
  g.skills.resetTurnFlags(2);
  assert.equal(g.skills.isSuitSealed(SuitType.Club), true);
  assert.equal(g.skills.isSuitSealed(SuitType.Heart), true);
  g.skills.resetTurnFlags(0);
  assert.equal(g.skills.isSuitSealed(SuitType.Club), false);
  assert.equal(g.skills.isSuitSealed(SuitType.Heart), true);
  g.players[1].isDead = true;
  assert.equal(g.skills.isSuitSealed(SuitType.Heart), false);
});

test('sealed originals cannot bypass the rule through Clorinde, Nahida, or a composite slash', async () => {
  const g = setup(['xiao', 'clorinde', 'nahida']);
  g.skills.getData(0).sealedSuits = { Club: true };
  Object.assign(g.skills.getData(1), { clorindeDuelUsed: true, clorindeDuelValue: 1 });
  const original = card('闪');
  g.players[1].handCards = [original];
  assert.equal(g.effects.getPlayTargetPlans(g.players[1])[original.id].playable, false);
  assert.equal(await g.effects.handleActivePlay(original, g.players[1]), false);
  const magic = card('无中生有');
  g.players[2].handCards = [magic];
  assert.equal(await g.skills.executeActiveSkill(g.players[2], 'nahida_metaphor', g.ctx(2)), false);
  assert.deepEqual(g.players[2].handCards, [magic]);
  assert.equal(Boolean(g.skills.getData(2).metaphorUsedThisTurn), false);
  assert.equal(await (g.flow as any).resolveActivePlay(
    createVirtualCard('杀', CardType.Basic, SuitType.Spade), g.players[1], [original, card('桃', SuitType.Heart)],
  ), false);
});

test('the authoritative seal context disables both human and AI active play', async () => {
  const g = setup(['xiao', 'jean']);
  g.skills.getData(0).sealedSuits = { Club: true };
  const player = g.players[1];
  const sealed = card('无中生有');
  const allowed = card('无中生有', SuitType.Heart);
  player.handCards = [sealed, allowed];
  const ctx = g.ctx(1);
  assert.equal((GamePage.prototype as any).canPlayCard.call({ skillManager: null }, sealed, player, ctx), false);
  assert.equal(await new AIDriver(1).promptPlayCard(player, ctx), 1);
});

test('a seal restricts active use while ordinary responses and self-rescue markers remain available', async () => {
  const g = setup(['xiao', 'kaeya']);
  g.skills.getData(0).sealedSuits = { Club: true };
  const player = g.players[1];
  const response = card('闪');
  player.handCards = [response];
  g.drivers.get(1)!.promptResponse = async () => response;
  assert.equal(await g.damage.askForResponse(player, '闪', null, null, g.drivers.get(1)!), response);
  const marker = card('桃');
  g.skills.getData(1).kayeaMarkers = [marker];
  assert.equal((g.skills as any).kaeyaUseMarkerWine(player), false);
  assert.equal(g.skills.tryUseMarkerAsWine(1), true);
  assert.ok(g.deck.discardPile.includes(marker));
});
