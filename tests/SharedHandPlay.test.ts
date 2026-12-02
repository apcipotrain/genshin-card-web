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
import { GenderType, type GameContextSnapshot, type IPlayerDriver } from '../src/core/types';

let nextId = 930_000;
const card = (name = '杀') => ({ ...createCard(CARD_DATA.find(c => c.Name === name)!), id: nextId++ });
function game(name = '杀') {
  const players = ['alhaitham', 'zhongli', 'jean'].map((hero, id) => createPlayer(id, hero, hero, hero, GenderType.None, 5));
  const shared = card(name), before = card('闪'), after = card('桃');
  players[1].handCards = [before, shared, after];
  let asked = 0, requestedId = shared.id;
  let firstRequest: ((ctx: GameContextSnapshot) => void) | undefined;
  const driver = {
    async promptPlayCard(_state: unknown, ctx: GameContextSnapshot) { if (asked++ === 0) { firstRequest?.(ctx); return -4; } return -1; },
    takeSharedHandCardRequest() { return requestedId; },
    async promptTarget() { return null; }, async promptYesNo() { return false; }, async promptResponse() { return null; },
  } as unknown as IPlayerDriver;
  const drivers = new Map(players.map(p => [p.id, driver]));
  const bus = new EventBus(), deck = new DeckManager(bus);
  const damage = new DamageSystem(deck, bus, drivers, players), equip = new EquipEffectManager(deck, bus, damage, drivers, players);
  const effects = new CardEffectManager(deck, bus, damage, equip, drivers, players);
  const skills = new SkillManager(deck, bus, damage, drivers, players);
  effects.skillManager = skills as any; damage.skillManager = skills as any;
  skills.getData(0).contractPartnerId = 1; skills.getData(1).contractPartnerId = 0;
  const flow = new GameFlowController(players, deck, bus, effects, damage, equip, drivers);
  flow.skillManager = skills as any; flow.aiActionDelayMs = 0;
  return { players, shared, before, after, skills, effects, deck, flow,
    request(id: number) { requestedId = id; }, onFirst(callback: (ctx: GameContextSnapshot) => void) { firstRequest = callback; } };
}

test('cancelled shared targeting returns the same physical card to its original position', async () => {
  const g = game();
  g.onFirst(ctx => {
    assert.ok(ctx.playTargets?.[g.shared.id], 'authorized shared card receives an authoritative target preview');
    assert.deepEqual(g.players[0].handCards, [], 'previews do not move either hand');
  });
  await g.flow.playPhase(g.players[0]);
  assert.deepEqual(g.players[0].handCards, []);
  assert.deepEqual(g.players[1].handCards, [g.before, g.shared, g.after]);
  assert.deepEqual(g.deck.discardPile, []);
  assert.equal(g.players[0].slashUsedCount, 0);
});

test('a successful shared card is consumed once by the authoritative rule engine', async () => {
  const g = game('无中生有');
  const draws = [card('杀'), card('闪')]; g.deck.drawPile = [...draws];
  await g.flow.playPhase(g.players[0]);
  assert.deepEqual(g.players[0].handCards, draws);
  assert.deepEqual(g.players[1].handCards, [g.before, g.after]);
  assert.deepEqual(g.deck.discardPile, [g.shared]);
});

test('a successfully used shared card legitimately reclaimed by a skill is not returned to the partner', async () => {
  const g = game('决斗');
  // Existing Daixian reclamation is a successful effect, separate from cancellation rollback.
  g.effects.handleActivePlay = async (played, source) => { (played as any)._daixianClaimed = true; source.handCards.push(played); return true; };
  await g.flow.playPhase(g.players[0]);
  assert.deepEqual(g.players[0].handCards, [g.shared]);
  assert.deepEqual(g.players[1].handCards, [g.before, g.after]);
  assert.deepEqual(g.deck.discardPile, []);
});

test('shared choices are revalidated against the current contract and actual card ownership', async t => {
  for (const reason of ['foreign-card', 'broken-pair', 'revoked-while-waiting', 'dead-partner', 'disabled-skills']) await t.test(reason, async () => {
    const g = game('无中生有');
    g.players[2].handCards = [card('桃')];
    if (reason === 'foreign-card') g.request(g.players[2].handCards[0].id);
    if (reason === 'broken-pair') delete g.skills.getData(1).contractPartnerId;
    if (reason === 'dead-partner') g.players[1].isDead = true;
    if (reason === 'disabled-skills') (g.skills as any)._clorindeTroupeActive = true;
    if (reason === 'revoked-while-waiting') g.onFirst(() => { delete g.skills.getData(0).contractPartnerId; });
    const unrelated = [...g.players[2].handCards];
    await g.flow.playPhase(g.players[0]);
    assert.deepEqual(g.players[0].handCards, []);
    assert.deepEqual(g.players[1].handCards, [g.before, g.shared, g.after]);
    assert.deepEqual(g.players[2].handCards, unrelated);
    assert.deepEqual(g.deck.discardPile, []);
  });
});
