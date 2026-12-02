import test from 'node:test';
import assert from 'node:assert/strict';
import { EventBus } from '../src/core/EventBus';
import { DeckManager } from '../src/core/DeckManager';
import { SkillManager } from '../src/core/skills/SkillManager';
import { createPlayer } from '../src/core/Player';
import { createCard } from '../src/core/Card';
import { CARD_DATA } from '../src/data/CardData';
import { EquipmentType, GameEvent, GenderType, SuitType, type GameContextSnapshot, type IPlayerDriver } from '../src/core/types';

function card(suit = SuitType.Club) {
  return { ...createCard(CARD_DATA.find(value => value.Name === '杀')!), suit };
}

function setup(hero: string) {
  const players = [hero, 'kaeya', 'jean'].map((heroId, id) => createPlayer(id, heroId, heroId, heroId, GenderType.None, 5));
  const bus = new EventBus();
  const logs: any[] = [];
  bus.on(GameEvent.Log, event => logs.push(event.data));
  const deck = new DeckManager(bus);
  deck.drawPile = Array.from({ length: 8 }, () => card());
  const drivers = new Map(players.map(player => [player.id, {
    promptYesNo: async () => false,
    promptTarget: async () => null,
    promptSelectCard: async () => -1,
    promptSelectSkill: async () => -1,
    promptSelectOption: async () => -1,
    promptNaviaPersuadeMode: async () => 0,
  } as unknown as IPlayerDriver]));
  const losses: number[] = [];
  const damage = { async applyHealthLoss(player: typeof players[0], amount: number) { losses.push(amount); player.hp -= amount; } };
  const skills = new SkillManager(deck, bus, damage as any, drivers, players);
  const ctx = { currentPlayerId: 0, players } as unknown as GameContextSnapshot;
  return { players, actor: players[0], deck, drivers, driver: drivers.get(0)! as any, skills, ctx, losses, logs };
}

test('Olorun turn-start Soul asks before any health loss and refusal does not select or steal a skill', async () => {
  const g = setup('olorun');
  g.players[1].isDead = true;
  let confirmations = 0;
  g.driver.promptYesNo = async (text: string) => { confirmations++; assert.match(text, /残魂/); return false; };
  g.driver.promptTarget = async () => { assert.fail('refusing Soul must not ask for a target'); };
  await g.skills.onTurnStart(g.actor, g.ctx);
  assert.equal(confirmations, 1);
  assert.equal(g.actor.hp, 5);
  assert.deepEqual(g.losses, []);
  assert.equal(g.skills.getData(0).stolenSkillId, undefined);
  assert.equal(g.logs.length, 0);
  const soul = g.skills.getSkills(g.actor, g.ctx).find(skill => skill.id === 'olorun_soul')!;
  assert.equal(soul.type, 'trigger', 'turn-start selection must not also expose a repeatable play-phase action');
  assert.equal(soul.usable(g.actor, g.ctx), false);
});

test('Olorun Soul does not ask when there is no deceased character to copy', async () => {
  const g = setup('olorun');
  g.driver.promptYesNo = async () => assert.fail('Soul has no legal target');
  await g.skills.onTurnStart(g.actor, g.ctx);
  assert.deepEqual(g.losses, []);
});

test('Olorun can cancel Soul target or skill selection without paying its health cost', async t => {
  for (const stage of ['target', 'skill', 'invalid-skill']) await t.test(stage, async () => {
    const g = setup('olorun');
    g.players[1].isDead = true;
    g.driver.promptYesNo = async () => true;
    g.driver.promptTarget = async () => stage === 'target' ? null : 1;
    g.driver.promptSelectSkill = async () => stage === 'invalid-skill' ? 999 : -1;
    assert.equal(await g.skills.olorunSoul(g.actor, g.ctx), false);
    assert.equal(g.actor.hp, 5);
    assert.deepEqual(g.losses, []);
    assert.equal(g.skills.getData(0).stolenSkillId, undefined);
    assert.equal(g.logs.length, 0);
  });
});

test('confirmed Soul commits one health cost only after valid character and skill choices', async () => {
  const g = setup('olorun');
  const dead = g.players[1];
  dead.isDead = true;
  const copied = g.skills.getSkills(dead, g.ctx)[0];
  const order: string[] = [];
  g.driver.promptYesNo = async () => { order.push('confirm'); return true; };
  g.driver.promptTarget = async () => { order.push('target'); assert.equal(g.actor.hp, 5); return dead.id; };
  g.driver.promptSelectSkill = async () => { order.push('skill'); assert.equal(g.actor.hp, 5); return 0; };
  assert.equal(await g.skills.olorunSoul(g.actor, g.ctx), true);
  assert.deepEqual(order, ['confirm', 'target', 'skill']);
  assert.deepEqual(g.losses, [1]);
  assert.equal(g.actor.hp, 4);
  assert.equal(g.skills.getData(0).stolenSkillId, copied.id);
  assert.equal(g.skills.getData(0).stolenSkillHeroId, dead.heroId);
  assert.ok(g.logs.some(log => log.skillName === '残魂'));
});

test('Varka Northwind cancellation never turns a missing card choice into discarding the last card', async t => {
  for (const selection of [-1, 99, null]) await t.test(String(selection), async () => {
    const g = setup('varka');
    const held = [card(), card(SuitType.Heart)];
    g.actor.handCards = [...held];
    g.driver.promptYesNo = async () => true;
    g.driver.promptSelectCard = async () => selection;
    assert.equal(await g.skills.varkaNorthwindPrompt(g.actor), false);
    assert.deepEqual(g.actor.handCards, held);
    assert.deepEqual(g.deck.discardPile, []);
    assert.equal(g.logs.length, 0);
  });
});

test('Varka Northwind pays exactly the selected card after acceptance', async () => {
  const g = setup('varka');
  const held = [card(), card(SuitType.Heart)];
  g.actor.handCards = [...held];
  g.driver.promptYesNo = async () => true;
  g.driver.promptSelectCard = async () => 1;
  assert.equal(await g.skills.varkaNorthwindPrompt(g.actor), true);
  assert.deepEqual(g.actor.handCards, [held[0]]);
  assert.deepEqual(g.deck.discardPile, [held[1]]);
  assert.ok(g.logs.some(log => log.skillName === '北风'));
});

test('Lauma can cancel the second card or recipient without discarding the selected cards', async t => {
  for (const stage of ['second-card', 'target']) await t.test(stage, async () => {
    const g = setup('lauma');
    const held = [card(SuitType.Heart), card()];
    g.actor.handCards = [...held];
    g.actor.hp = 3;
    let selection = 0;
    g.driver.promptSelectCard = async () => selection++ === 0 ? 0 : stage === 'second-card' ? -1 : 1;
    g.driver.promptTarget = async () => { assert.deepEqual(g.actor.handCards, held); return null; };
    assert.equal(await g.skills.laumaMoonsong(g.actor, g.ctx), false);
    assert.deepEqual(g.actor.handCards, held);
    assert.equal(g.actor.hp, 3);
    assert.deepEqual(g.deck.discardPile, []);
    assert.equal(Boolean(g.skills.getData(0).moonsongUsedThisTurn), false);
  });
});

test('accepted Lauma Moonsong commits both colors, the draw and healing once', async () => {
  const g = setup('lauma');
  const held = [card(SuitType.Heart), card()];
  g.actor.handCards = [...held];
  g.actor.hp = 3;
  let selection = 0;
  g.driver.promptSelectCard = async () => selection++;
  g.driver.promptTarget = async () => 2;
  assert.equal(await g.skills.laumaMoonsong(g.actor, g.ctx), true);
  assert.deepEqual(g.actor.handCards, []);
  assert.equal(g.deck.discardPile.length, 2);
  assert.ok(held.every(value => g.deck.discardPile.includes(value)));
  assert.equal(g.players[2].handCards.length, 2);
  assert.equal(g.actor.hp, 4);
  assert.equal(g.skills.getData(0).moonsongUsedThisTurn, true);
});

test('Navia cancellation after choosing a mode preserves cards and the once-per-turn use', async t => {
  for (const stage of ['give-card', 'give-target', 'take-card']) await t.test(stage, async () => {
    const g = setup('navia');
    const own = card(), other = card(SuitType.Heart);
    g.actor.handCards = [own];
    g.players[1].handCards = [other];
    g.driver.promptNaviaPersuadeMode = async () => stage === 'take-card' ? 2 : 1;
    g.driver.promptSelectCard = async () => stage === 'give-card' ? -1 : 0;
    g.driver.promptTarget = async () => stage === 'give-target' ? null : 1;
    (g.drivers.get(1)! as any).promptSelectCard = async () => -1;
    assert.equal(await g.skills.naviaPersuade(g.actor, g.ctx), false);
    assert.deepEqual(g.actor.handCards, [own]);
    assert.deepEqual(g.players[1].handCards, [other]);
    assert.equal(Boolean(g.skills.getData(0).naviaPersuadeUsed), false);
    assert.equal(g.logs.length, 0);
  });
});

test('both accepted Navia modes consume the use only when a card is transferred', async t => {
  for (const mode of [1, 2]) await t.test(String(mode), async () => {
    const g = setup('navia');
    const own = card(), other = card(SuitType.Heart);
    g.actor.handCards = [own];
    g.players[1].handCards = [other];
    g.driver.promptNaviaPersuadeMode = async () => mode;
    g.driver.promptSelectCard = async () => 0;
    g.driver.promptTarget = async () => 1;
    (g.drivers.get(1)! as any).promptSelectCard = async () => 0;
    assert.equal(await g.skills.naviaPersuade(g.actor, g.ctx), true);
    assert.equal(g.skills.getData(0).naviaPersuadeUsed, true);
    assert.deepEqual(g.actor.handCards, mode === 1 ? [] : [own, other]);
    assert.deepEqual(g.players[1].handCards, mode === 1 ? [other, own] : []);
  });
});

test('existing optional late-roster triggers still honor refusal without changing cards or equipment', async () => {
  const tighnari = setup('tighnari');
  const before = [...tighnari.deck.drawPile];
  await tighnari.skills.tighnariPatrol(tighnari.actor, tighnari.ctx);
  assert.deepEqual(tighnari.deck.drawPile, before);
  assert.equal(await tighnari.skills.tighnariBiologyPrompt(tighnari.actor, tighnari.ctx), false);
  assert.deepEqual(tighnari.logs, []);
  const cyno = setup('cyno');
  const equip = card();
  cyno.players[1].equipZone[EquipmentType.Weapon] = equip;
  await cyno.skills.cynoDisciplineOnDamage(cyno.actor, cyno.players[1]);
  assert.equal(cyno.players[1].equipZone[EquipmentType.Weapon], equip);
  assert.deepEqual(cyno.deck.discardPile, []);
  const citlali = setup('citlali');
  assert.deepEqual(await citlali.skills.citlaliShamanPredict(citlali.actor), { suit: null, predicted: false });
  assert.equal(Boolean(citlali.skills.getData(0).shamanUsedThisRound), false);
  assert.equal(await citlali.skills.checkCitlaliObsidian(card(SuitType.Spade), citlali.players[1], citlali.ctx), false);
  assert.equal(Boolean(citlali.skills.getData(0).obsidianUsedThisTurn), false);
});
