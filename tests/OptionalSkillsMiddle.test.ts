import test from 'node:test';
import assert from 'node:assert/strict';
import { SkillManager } from '../src/core/skills/SkillManager';
import { CardEffectManager } from '../src/core/CardEffectManager';
import { DamageSystem } from '../src/core/DamageSystem';
import { EquipEffectManager } from '../src/core/EquipEffectManager';
import { GameFlowController } from '../src/core/GameFlowController';
import { DeckManager } from '../src/core/DeckManager';
import { EventBus } from '../src/core/EventBus';
import { createPlayer } from '../src/core/Player';
import { createCard } from '../src/core/Card';
import { CARD_DATA } from '../src/data/CardData';
import { ElementType, EquipmentType, GameEvent, GenderType, SuitType, type IPlayerDriver } from '../src/core/types';

let nextCardId = 70_000;
function card(name = '杀', suit = SuitType.Heart) {
  return { ...createCard(CARD_DATA.find(c => c.Name === name)!), suit, id: nextCardId++ };
}
function game(heroId: string) {
  const players = [heroId, 'ayaka', 'ganyu'].map((hero, id) => createPlayer(id, hero, hero, hero, GenderType.Female, 5));
  const prompts: string[] = [];
  const driver = { promptYesNo: async (text: string) => { prompts.push(text); return false; },
    promptTarget: async (_player: unknown, ids: number[]) => ids[0] ?? null,
    promptSelectCard: async () => -1 } as unknown as IPlayerDriver;
  const drivers = new Map(players.map(p => [p.id, driver]));
  const bus = new EventBus();
  const logs: string[] = [];
  bus.on(GameEvent.Log, event => logs.push(String(event.data.message)));
  const deck = new DeckManager(bus);
  const damage = new DamageSystem(deck, bus, drivers, players);
  const equip = new EquipEffectManager(deck, bus, damage, drivers, players);
  const effects = new CardEffectManager(deck, bus, damage, equip, drivers, players);
  const skills = new SkillManager(deck, bus, damage, drivers, players);
  effects.skillManager = skills as any;
  damage.skillManager = skills as any;
  skills.cardEffectManager = effects;
  return { players, actor: players[0], driver: driver as any, drivers, prompts, logs, bus, deck, damage, equip, effects, skills,
    ctx: () => (skills as any).buildContext(0) };
}

test('Nilou Flower Dance asks before any judgement, and declining leaves the deck and HP unchanged', async () => {
  const g = game('nilou');
  g.actor.hp = 3;
  const cards = [card('杀', SuitType.Spade), card('闪'), card('桃', SuitType.Diamond)];
  g.deck.drawPile = [...cards];
  await g.skills.nilouFlowerDance(g.actor);
  assert.equal(g.prompts.length, 1);
  assert.match(g.prompts[0], /花舞/);
  assert.deepEqual(g.deck.drawPile, cards);
  assert.deepEqual(g.actor.handCards, []);
  assert.equal(g.actor.hp, 3);
  assert.deepEqual(g.logs, []);
  g.driver.promptYesNo = async () => true;
  await g.skills.nilouFlowerDance(g.actor);
  assert.deepEqual(g.deck.drawPile, []);
  assert.deepEqual(g.actor.handCards, [cards[0]]);
  assert.deepEqual(g.deck.discardPile, cards.slice(1));
  assert.equal(g.actor.hp, 4);
  assert.ok(g.logs.some(line => line.includes('花舞')));
});

test('Dehya Lion Bristle retains the counterattack card and health unless the player accepts', async () => {
  const g = game('dehya');
  const source = g.players[1], slash = card();
  g.actor.hp = 3;
  g.actor.handCards = [slash];
  const hits: number[] = [];
  g.damage.applyHpChange = async target => { hits.push(target.id); target.hp--; };
  await g.skills.onAfterDamaged(g.actor, 1, card(), source);
  assert.match(g.prompts[0], /鬃狮/);
  assert.deepEqual(g.actor.handCards, [slash]);
  assert.deepEqual(g.deck.discardPile, []);
  assert.equal(g.actor.hp, 3);
  assert.deepEqual(hits, []);
  g.driver.promptYesNo = async () => true;
  await g.skills.onAfterDamaged(g.actor, 1, card(), source);
  assert.deepEqual(g.actor.handCards, []);
  assert.deepEqual(g.deck.discardPile, [slash]);
  assert.deepEqual(hits, [source.id]);
  assert.equal(g.actor.hp, 4);
});

test('Lyneya Revelation can be declined before revealing or consuming any deck card', async () => {
  const g = game('lyneya');
  const played = card(), top = card('闪');
  g.actor.handCards = [played];
  g.deck.drawPile = [top];
  let peeks = 0;
  const peek = g.deck.peekTopCard.bind(g.deck);
  g.deck.peekTopCard = () => { peeks++; return peek(); };
  assert.deepEqual(await g.skills.onBeforeCardUse(g.actor, played, g.ctx()), { useCard: played, returnCards: [] });
  assert.equal(peeks, 0);
  assert.deepEqual(g.deck.drawPile, [top]);
  assert.deepEqual(g.logs, []);
  assert.equal(g.skills.getData(g.actor.id)._lyneyaTopCardLog, undefined);
  assert.equal(g.skills.getData(g.actor.id).revelationUsedThisTurn, undefined);
  g.driver.promptYesNo = async () => true;
  assert.deepEqual(await g.skills.onBeforeCardUse(g.actor, played, g.ctx()), { useCard: top, returnCards: [played] });
  assert.equal(g.skills.getData(g.actor.id).revelationUsedThisTurn, true);
  assert.deepEqual(g.deck.drawPile, []);
});

test('Kaeya may use his last Slash normally without cavalry damage or extra targets', async () => {
  const g = game('kaeya');
  const resolved: Array<{ ids: number[]; damage: number | undefined }> = [];
  g.effects.processSlashTargets = async (_card, _source, targets, damage) => { resolved.push({ ids: targets.map(p => p.id), damage }); };
  assert.equal(await g.effects.executeSlashLogic(card(), g.actor), true);
  assert.match(g.prompts[0], /骑队/);
  assert.deepEqual(resolved, [{ ids: [1], damage: undefined }]);
  assert.ok(g.logs.every(line => !line.includes('骑队')));
  g.actor.slashUsedCount = 0;
  g.driver.promptYesNo = async () => true;
  assert.equal(await g.effects.executeSlashLogic(card(), g.actor), true);
  assert.deepEqual(resolved[1], { ids: [1, 2], damage: 2 });
});

test('Shenhe adds Ice Feather only with an explicit confirmation, including when a driver is unavailable', async () => {
  const g = game('shenhe'), target = g.players[1];
  g.drivers.delete(g.actor.id);
  await g.skills.applyShenheIceFeather(g.actor, target);
  assert.equal(g.skills.hasIceFeather(target), false);
  assert.equal(g.skills.getData(g.actor.id).icefeatherUsedThisTurn, undefined);
  g.drivers.set(g.actor.id, g.driver);
  await g.skills.applyShenheIceFeather(g.actor, target);
  assert.equal(g.skills.hasIceFeather(target), false);
  g.driver.promptYesNo = async () => true;
  await g.skills.applyShenheIceFeather(g.actor, target);
  assert.equal(g.skills.hasIceFeather(target), true);
  assert.equal(g.skills.getData(g.actor.id).icefeatherUsedThisTurn, true);
});

test('Kokomi Strategist asks about the optional Peach Garden independently of driver method availability', async () => {
  const g = game('kokomi');
  g.actor.handCards = [card(), card('闪')];
  g.actor.hp = 3;
  g.players[1].hp = 3;
  assert.equal(await g.skills.kokomiStrategist(g.actor, g.ctx()), true);
  assert.match(g.prompts[0], /军师/);
  assert.equal(g.players[1].handCards.length, 2);
  assert.equal(g.actor.hp, 3);
  assert.equal(g.players[1].hp, 3);
  assert.ok(g.logs.every(line => !line.includes('视为使用【桃园结义】')));
});

test('Kinich Ajaw remains awaited until the optional input finishes and refusal does not spend the skill', async () => {
  const g = game('kinich');
  let answer!: (value: boolean) => void;
  g.driver.promptYesNo = () => new Promise<boolean>(resolve => { answer = resolve; });
  let settled = false;
  const pending = g.skills.onKinichAjaw(g.actor, g.players[1]).then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  answer(false);
  await pending;
  assert.equal(g.skills.getData(g.actor.id).ajawUsedThisTurn, undefined);
  assert.ok(g.players.every(p => !p.isChained));
  g.driver.promptYesNo = async () => true;
  await g.skills.onKinichAjaw(g.actor, g.players[1]);
  assert.equal(g.players[0].isChained, true);
  assert.equal(g.skills.getData(g.actor.id).ajawUsedThisTurn, true);
});

test('Kinich Fireback cannot consume equipment when confirmation is unavailable', async () => {
  const g = game('kinich'), equipment = card('诸葛连弩');
  g.actor.equipZone[EquipmentType.Weapon] = equipment;
  g.driver.promptYesNo = undefined;
  assert.equal(await g.skills.kinichFireback(g.actor, g.ctx()), false);
  assert.equal(g.actor.equipZone[EquipmentType.Weapon], equipment);
  assert.deepEqual(g.deck.discardPile, []);
  assert.equal(g.skills.getData(g.actor.id).firebackUsedThisTurn, undefined);
});

test('fire damage awaits the real Ajaw decision before damaged, dying and chain hooks continue', async () => {
  const g = game('kinich'), target = g.players[1];
  const fireSlash = { ...card(), element: ElementType.Pyro };
  target.hp = 1;
  target.isChained = true;
  const steps: string[] = [];
  let answer!: (value: boolean) => void;
  let entered!: () => void;
  const promptEntered = new Promise<void>(resolve => { entered = resolve; });
  g.driver.promptYesNo = (text: string) => {
    assert.match(text, /阿乔/);
    steps.push('ajaw-choice');
    entered();
    return new Promise<boolean>(resolve => { answer = resolve; });
  };
  g.skills.onAfterDamaged = async () => { steps.push('after-damaged'); };
  g.skills.onHpChanged = async () => { steps.push('hp-change-hook'); };
  g.damage.handleDyingStatus = async () => { steps.push('dying'); };
  g.damage.onTransmitChain = async () => { steps.push('chain'); };
  let settled = false;
  const pending = g.damage.applyHpChange(target, -1, fireSlash, g.actor).then(() => { settled = true; });
  await promptEntered;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(target.hp, 0, 'the damage happened before the after-damage optional trigger');
  assert.equal(settled, false);
  assert.deepEqual(steps, ['ajaw-choice']);
  assert.equal(g.skills.getData(g.actor.id).ajawUsedThisTurn, undefined);
  answer(false);
  await pending;
  assert.deepEqual(steps, ['ajaw-choice', 'after-damaged', 'hp-change-hook', 'dying', 'chain']);
  assert.equal(g.skills.getData(g.actor.id).ajawUsedThisTurn, undefined);
});

for (const [heroId, skillName] of [['lyneya', '启喻'], ['kaeya', '骑队']]) {
  test(`declining ${skillName} still resolves and discards the original Slash through the play phase`, async () => {
    const g = game(heroId);
    const slash = card(), top = card('闪');
    g.actor.handCards = [slash];
    g.deck.drawPile = [top];
    const cardEvents: number[] = [];
    g.bus.on(GameEvent.CardPlayed, event => cardEvents.push(event.data.card.id));
    const targetRequests: string[] = [];
    g.driver.promptTarget = async (_player: unknown, ids: number[], reason: string) => {
      targetRequests.push(reason);
      return ids[0] ?? null;
    };
    let plays = 0;
    g.driver.promptPlayCard = async () => plays++ === 0 ? 0 : -1;
    g.driver.promptResponse = async () => null;
    const flow = new GameFlowController(g.players, g.deck, g.bus, g.effects, g.damage, g.equip, g.drivers);
    flow.skillManager = g.skills as any;
    flow.aiActionDelayMs = 0;
    try {
      await flow.playPhase(g.actor);
      assert.deepEqual(g.actor.handCards, []);
      assert.equal(g.players[1].hp, 4, 'a declined skill does not change normal Slash damage');
      assert.equal(g.actor.slashUsedCount, 1);
      assert.deepEqual(cardEvents, [slash.id]);
      assert.deepEqual(g.deck.discardPile.map(c => c.id), [slash.id]);
      assert.deepEqual(g.deck.drawPile.map(c => c.id), [top.id]);
      assert.deepEqual(targetRequests, ['杀']);
      assert.equal(g.prompts.length, 1);
      assert.match(g.prompts[0], new RegExp(skillName));
      assert.ok(g.logs.every(line => !line.includes(skillName)), 'refusal must not announce skill activation');
    } finally { flow.abort(); }
  });
}
