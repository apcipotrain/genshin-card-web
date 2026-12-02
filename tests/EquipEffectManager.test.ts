import test from 'node:test';
import assert from 'node:assert/strict';
import { EquipEffectManager } from '../src/core/EquipEffectManager';
import { CardEffectManager } from '../src/core/CardEffectManager';
import { DamageSystem } from '../src/core/DamageSystem';
import { DeckManager } from '../src/core/DeckManager';
import { EventBus } from '../src/core/EventBus';
import { GameFlowController } from '../src/core/GameFlowController';
import { SkillManager } from '../src/core/skills/SkillManager';
import { createPlayer } from '../src/core/Player';
import { createCard } from '../src/core/Card';
import { CARD_DATA } from '../src/data/CardData';
import { EquipmentType, Faction, GenderType, GameEvent, RoleType, type IPlayerDriver, type PlayerState } from '../src/core/types';

function setup(reply: unknown, handCount = 3, armorName = '八卦阵') {
  let nextId = 1000;
  const card = (name: string) => ({ ...createCard(CARD_DATA.find(data => data.Name === name)!), id: nextId++ });
  const source = createPlayer(0, '测试玩家', 'shenhe', '申鹤', GenderType.Female, 5);
  const target = createPlayer(1, '目标', 'kaeya', '凯亚', GenderType.Male, 5);
  const hand = ['杀', '闪', '桃'].slice(0, handCount).map(card);
  source.handCards = [...hand];
  const axe = card('贯石斧');
  const armor = card(armorName);
  source.equipZone[EquipmentType.Weapon] = axe;
  source.equipZone[EquipmentType.Armor] = armor;
  const bus = new EventBus();
  const deck = new DeckManager(bus);
  const owners: unknown[] = [];
  bus.on(GameEvent.CardDiscarded, event => owners.push(event.data.playerId));
  let prompts = 0;
  const driver = {
    promptWeaponEffect: async () => true,
    promptDiscardMulti: async (_state: unknown, count: number, ctx: any) => {
      prompts++;
      assert.equal(count, 2);
      assert.deepEqual(ctx.discardPrompt, { title: '贯石斧', excludedCardIds: [axe.id] });
      return reply;
    },
  };
  const manager = new EquipEffectManager(deck, bus, {} as any, new Map([[0, driver as any]]), [source, target]);
  const run = () => manager.handleWeaponOnDodgeSuccess(source, target, card('杀'));
  return { source, target, hand, axe, armor, deck, owners, run, prompts: () => prompts };
}

for (const indices of [[0, 1], [1, 0]]) {
  test(`axe consumes the original adjacent hand cards for selection ${indices}`, async () => {
    const game = setup(indices);
    assert.equal(await game.run(), true);
    assert.deepEqual(game.source.handCards, [game.hand[2]]);
    assert.deepEqual(new Set(game.deck.discardPile), new Set([game.hand[0], game.hand[1]]));
    assert.equal(game.source.equipZone[EquipmentType.Weapon], game.axe);
    assert.deepEqual(game.owners, [0, 0]);
  });
}

test('axe equipment indices include the weapon slot while selecting hand plus armor', async () => {
  const game = setup([1, 4]); // hand 0..2, weapon 3, armor 4
  assert.equal(await game.run(), true);
  assert.deepEqual(game.source.handCards, [game.hand[0], game.hand[2]]);
  assert.equal(game.source.equipZone[EquipmentType.Armor], null);
  assert.equal(game.source.equipZone[EquipmentType.Weapon], game.axe);
  assert.deepEqual(game.deck.discardPile, [game.hand[1], game.armor]);
});

test('malformed, duplicate, weapon and excess selections cannot discard extra cards', async () => {
  const game = setup([3, 0, 0, -1, 0.5, '1', NaN, 999, 1, 2, 4]);
  assert.equal(await game.run(), true);
  assert.deepEqual(game.deck.discardPile, [game.hand[0], game.hand[1]]);
  assert.deepEqual(game.source.handCards, [game.hand[2]]);
  assert.equal(game.source.equipZone[EquipmentType.Weapon], game.axe);
  assert.equal(game.source.equipZone[EquipmentType.Armor], game.armor);
});

for (const reply of [[], null, { invalid: true }]) {
  test(`axe automatically fills an empty or invalid reply ${JSON.stringify(reply)}`, async () => {
    const game = setup(reply, 1);
    assert.equal(await game.run(), true);
    assert.deepEqual(game.deck.discardPile, [game.hand[0], game.armor]);
    assert.equal(game.source.handCards.length, 0);
    assert.equal(game.source.equipZone[EquipmentType.Weapon], game.axe);
  });
}

test('axe cannot activate with fewer than two eligible cards', async () => {
  const game = setup([], 0);
  assert.equal(await game.run(), false);
  assert.equal(game.prompts(), 0);
  assert.equal(game.deck.discardPile.length, 0);
  assert.equal(game.source.equipZone[EquipmentType.Weapon], game.axe);
  assert.equal(game.source.equipZone[EquipmentType.Armor], game.armor);
});

test('discarding Silver Lion as axe cost applies its armor loss effect once', async () => {
  const game = setup([0, 4, 4], 3, '白银狮子');
  game.source.hp = 2;
  assert.equal(await game.run(), true);
  assert.equal(game.source.hp, 3);
  assert.equal(game.source.equipZone[EquipmentType.Armor], null);
  assert.deepEqual(game.deck.discardPile, [game.hand[0], game.armor]);
});

test('playing weapons retains the equipped card and sends only the replaced weapon to discard', async () => {
  const source = createPlayer(0, '测试玩家', 'shenhe', '申鹤', GenderType.Female, 5);
  const firstWeapon = createCard(CARD_DATA.find(data => data.Name === '寒冰剑')!);
  const secondWeapon = createCard(CARD_DATA.find(data => data.Name === '贯石斧')!);
  source.handCards = [firstWeapon, secondWeapon];

  const players = [source];
  const bus = new EventBus();
  const deck = new DeckManager(bus);
  const driver = {
    async promptPlayCard(player: PlayerState) {
      return player.handCards.length ? 0 : -1;
    },
  } as IPlayerDriver;
  const drivers = new Map([[source.id, driver]]);
  const damage = new DamageSystem(deck, bus, drivers, players);
  const equip = new EquipEffectManager(deck, bus, damage, drivers, players);
  const effects = new CardEffectManager(deck, bus, damage, equip, drivers, players);
  const flow = new GameFlowController(players, deck, bus, effects, damage, equip, drivers);
  const discarded: unknown[] = [];
  bus.on(GameEvent.CardDiscarded, event => discarded.push(event.data));

  await flow['playPhase'](source);

  assert.deepEqual(source.handCards, []);
  assert.equal(source.equipZone[EquipmentType.Weapon], secondWeapon);
  assert.deepEqual(deck.discardPile, [firstWeapon]);
  assert.deepEqual(discarded, [{
    card: firstWeapon,
    playerId: source.id,
    discardPileCount: 1,
    cause: 'equipment-replaced',
  }]);
});

for (const pve of [false, true]) {
  test(`${pve ? 'PVE' : 'PVP'} stops a multi-target card when the first death decides the match`, async () => {
    const victim = createPlayer(0, '目标', 'jean', '琴', GenderType.Female, 4);
    const later = createPlayer(1, '后继目标', 'kaeya', '凯亚', GenderType.Male, 4);
    const source = createPlayer(2, '出牌者', 'shenhe', '申鹤', GenderType.Female, 5);
    const players = [victim, later, source];
    if (pve) {
      victim.faction = Faction.Enemy;
      later.faction = source.faction = Faction.Ally;
    } else {
      victim.role = RoleType.Monarch;
      later.role = RoleType.Minister;
      source.role = RoleType.Rebel;
      victim.isFlipped = later.isFlipped = true;
    }
    const playedCard = createCard(CARD_DATA.find(data => data.Name === '万箭齐发')!);
    source.handCards = [playedCard];

    const bus = new EventBus();
    const deck = new DeckManager(bus);
    const dodgePrompts: number[] = [];
    const driver = {
      async promptPlayCard(player: PlayerState) {
        assert.equal(player, source);
        assert.equal(player.handCards.length, 1);
        return 0;
      },
      async promptResponse(player: PlayerState, cardName: string) {
        if (cardName === '闪') dodgePrompts.push(player.id);
        return null;
      },
    } as IPlayerDriver;
    const drivers = new Map(players.map(player => [player.id, driver]));
    const damage = new DamageSystem(deck, bus, drivers, players);
    const equip = new EquipEffectManager(deck, bus, damage, drivers, players);
    const effects = new CardEffectManager(deck, bus, damage, equip, drivers, players);
    const flow = new GameFlowController(players, deck, bus, effects, damage, equip, drivers);
    flow.turnDelayMs = 0;
    bus.on(GameEvent.RolesAssigned, () => { victim.hp = 1; });
    const results: unknown[] = [];
    bus.on(GameEvent.GameOver, event => results.push(event.data.winner));

    await flow.startGame(undefined, pve ? [source.id, victim.id, later.id] : undefined);

    const winner = pve ? '友方阵营' : '反贼阵营';
    assert.deepEqual(results, [winner]);
    assert.equal(flow.gameOverWinner, winner);
    assert.equal(victim.isDead, true);
    assert.equal(later.hp, later.maxHp);
    assert.deepEqual(dodgePrompts, [victim.id]);
    assert.equal(flow.killStats.get(source.id)?.[pve ? 'rebel' : 'monarch'], 1);
    assert.equal(deck.discardPile.filter(card => card === playedCard).length, 1);
  });
}

test('a monarch death during chained damage stops the rest of the chain', async () => {
  const names = ['琴', '凯亚', '申鹤', '凝光'];
  const heroes = ['jean', 'kaeya', 'shenhe', 'ningguang'];
  const [monarch, later, source, first] = names.map((name, id) =>
    createPlayer(id, name, heroes[id], name, GenderType.None, 4));
  const players = [monarch, later, source, first];
  monarch.role = RoleType.Monarch;
  later.role = RoleType.Minister;
  source.role = first.role = RoleType.Rebel;
  monarch.isFlipped = later.isFlipped = true;
  monarch.isChained = later.isChained = first.isChained = true;
  source.handCards = [createCard(CARD_DATA.find(data => data.Name === '火杀')!)];

  const bus = new EventBus();
  const deck = new DeckManager(bus);
  const driver = {
    async promptPlayCard(player: PlayerState) {
      assert.equal(player, source);
      return player.handCards.length ? 0 : -1;
    },
    async promptTarget() { return first.id; },
    async promptResponse() { return null; },
  } as IPlayerDriver;
  const drivers = new Map(players.map(player => [player.id, driver]));
  const damage = new DamageSystem(deck, bus, drivers, players);
  const equip = new EquipEffectManager(deck, bus, damage, drivers, players);
  const effects = new CardEffectManager(deck, bus, damage, equip, drivers, players);
  damage.onTransmitChain = (target, amount, card, attacker) =>
    effects.transmitChainedDamage(target, amount, card, attacker, false);
  const flow = new GameFlowController(players, deck, bus, effects, damage, equip, drivers);
  flow.turnDelayMs = 0;
  bus.on(GameEvent.RolesAssigned, () => { monarch.hp = 1; });

  await flow.startGame();

  assert.equal(flow.gameOverWinner, '反贼阵营');
  assert.equal(first.hp, first.maxHp - 1);
  assert.equal(monarch.isDead, true);
  assert.equal(later.hp, later.maxHp);
  assert.equal(later.isChained, true);
});

test('a winning ZhanBa Slash discards its two physical cards exactly once', async () => {
  const monarch = createPlayer(0, '主公', 'jean', '琴', GenderType.Female, 4);
  const source = createPlayer(1, '出牌者', 'shenhe', '申鹤', GenderType.Female, 5);
  const players = [monarch, source];
  monarch.role = RoleType.Monarch;
  source.role = RoleType.Rebel;
  monarch.isFlipped = true;
  source.equipZone[EquipmentType.Weapon] = createCard(CARD_DATA.find(data => data.Name === '丈八蛇矛')!);
  const physicalCards = ['闪', '桃'].map(name => createCard(CARD_DATA.find(data => data.Name === name)!));
  source.handCards = [...physicalCards];

  const bus = new EventBus();
  const deck = new DeckManager(bus);
  const prompts: string[] = [];
  const driver = {
    async promptPlayCard(player: PlayerState) {
      assert.equal(player, source);
      prompts.push('play');
      return -2;
    },
    async promptZhanBa() { return [0, 1]; },
    async promptTarget() { return monarch.id; },
    async promptResponse() { return null; },
  } as IPlayerDriver;
  const drivers = new Map(players.map(player => [player.id, driver]));
  const damage = new DamageSystem(deck, bus, drivers, players);
  const equip = new EquipEffectManager(deck, bus, damage, drivers, players);
  const effects = new CardEffectManager(deck, bus, damage, equip, drivers, players);
  const flow = new GameFlowController(players, deck, bus, effects, damage, equip, drivers);
  flow.turnDelayMs = 0;
  bus.on(GameEvent.RolesAssigned, () => { monarch.hp = 1; });

  await flow.startGame();

  assert.equal(flow.gameOverWinner, '反贼阵营');
  assert.deepEqual(prompts, ['play']);
  assert.deepEqual(source.handCards, []);
  assert.deepEqual(deck.discardPile, physicalCards);
  assert.equal(deck.discardPile.some(card => card.isVirtual), false);
  assert.equal(source.equipZone[EquipmentType.Weapon]?.name, '丈八蛇矛');
});

function targetingGame(heroId = 'albedo') {
  const players = Array.from({ length: 5 }, (_, id) =>
    createPlayer(id, `玩家${id}`, id === 0 ? heroId : 'albedo', `角色${id}`, GenderType.None, 5));
  const prompts: Array<{ reason: string; targets: number[] }> = [];
  const replies: Array<number | null> = [];
  const driver = {
    async promptTarget(_state: PlayerState, targets: number[], reason: string) {
      prompts.push({ reason, targets: [...targets] });
      return replies.shift() ?? null;
    },
    async promptResponse() { return null; },
    async promptNullification() { return false; },
    async promptIronChainMode() { return 'chain'; },
    async promptShowCard() { return 0; },
  } as IPlayerDriver;
  const drivers = new Map(players.map(player => [player.id, driver]));
  const bus = new EventBus();
  const deck = new DeckManager(bus);
  const damage = new DamageSystem(deck, bus, drivers, players);
  const equip = new EquipEffectManager(deck, bus, damage, drivers, players);
  const effects = new CardEffectManager(deck, bus, damage, equip, drivers, players);
  const skills = new SkillManager(deck, bus, damage, drivers, players);
  effects.skillManager = skills as any;
  damage.skillManager = skills as any;
  const card = (name: string) => createCard(CARD_DATA.find(data => data.Name === name)!);
  return { players, source: players[0], effects, skills, bus, prompts, replies, card };
}

test('Slash target preview is side-effect free and uses the same range and immunity checks as resolution', async () => {
  const game = targetingGame();
  const slash = game.card('杀');
  game.source.handCards = [slash, game.card('闪')];
  game.players[1].heroId = 'raiden';
  const logs: unknown[] = [];
  game.bus.on(GameEvent.Log, event => logs.push(event.data));

  const plan = game.effects.getPlayTargetPlan(slash, game.source)!;
  assert.deepEqual(plan.steps, [{ reason: '杀', validTargets: [4] }]);
  assert.deepEqual(game.source.handCards, [slash, game.source.handCards[1]]);
  assert.deepEqual(logs, []);
  assert.equal(game.source.slashUsedCount, 0);

  game.source.handCards.shift();
  game.replies.push(4);
  assert.equal(await game.effects.handleActivePlay(slash, game.source), true);
  assert.deepEqual(game.prompts[0], { reason: plan.steps[0].reason, targets: plan.steps[0].validTargets });
  assert.equal(game.players[4].hp, 4);
  assert.equal(game.players[1].hp, 5);
});

test('target plans preserve delayed-trick, horse and transformation restrictions', () => {
  const game = targetingGame('nilou');
  game.skills.getData(0).nilouStance = '水月';
  const red = game.card('桃');
  game.source.handCards = [red];
  assert.equal(game.effects.getPlayTargetPlans(game.source)[red.id].playable, true);
  game.source.slashUsedCount = 1;
  assert.equal(game.effects.getPlayTargetPlans(game.source)[red.id].playable, false);
  game.source.slashUsedCount = 0;
  assert.equal(game.effects.getPlayTargetPlan(red, game.source)?.steps[0].reason, '桃');
  assert.deepEqual(game.effects.getPlayTargetPlan(red, game.source)?.steps[0].validTargets, [1, 4]);

  game.source.heroId = 'clorinde';
  Object.assign(game.skills.getData(0), { clorindeDuelUsed: true, clorindeDuelValue: 1 });
  assert.equal(game.effects.getPlayTargetPlan(red, game.source)?.steps[0].reason, '决斗');
  game.source.heroId = 'albedo';
  const famine = game.card('兵粮寸断');
  game.players[1].judgeZone.push(famine);
  game.players[4].equipZone[EquipmentType.DefensiveHorse] = game.card('的卢');
  assert.deepEqual(game.effects.getPlayTargetPlan(famine, game.source)?.steps[0].validTargets, []);
  game.source.equipZone[EquipmentType.OffensiveHorse] = game.card('赤兔');
  assert.deepEqual(game.effects.getPlayTargetPlan(famine, game.source)?.steps[0].validTargets, [2, 3, 4]);

  game.source.heroId = 'varka';
  game.source.equipZone[EquipmentType.OffensiveHorse] = null;
  (game.skills as any).currentTurnPlayerId = game.source.id;
  game.skills.getData(0).varkaLetterTarget = 2;
  assert.deepEqual(game.effects.getPlayTargetPlan(game.card('杀'), game.source)?.steps[0].validTargets, [1, 2]);
});

for (const heroId of ['albedo', 'kaeya']) {
  test(`${heroId === 'kaeya' ? 'Cavalry' : 'Fang Tian'} preview and execution keep selected targets and stop optional choices`, async () => {
    const game = targetingGame(heroId);
    const confirmations: string[] = [];
    game.skills.drivers.get(game.source.id)!.promptYesNo = async question => {
      confirmations.push(question);
      assert.match(question, /骑队/);
      return true;
    };
    const slash = game.card('杀');
    game.source.handCards = [slash];
    game.source.equipZone[EquipmentType.Weapon] = game.card('方天画戟');
    const plan = game.effects.getPlayTargetPlan(slash, game.source)!;
    assert.equal(plan.mode, 'multi');
    assert.equal(plan.steps.length, heroId === 'kaeya' ? 4 : 3);
    assert.equal(plan.steps[0].optional, false);
    assert.equal(plan.steps[1].optional, true);
    assert.deepEqual(confirmations, [], 'previewing legal targets must not activate an optional skill');
    game.source.handCards = [];
    game.replies.push(2, 4, null);

    assert.equal(await game.effects.handleActivePlay(slash, game.source), true);
    assert.equal(confirmations.length, heroId === 'kaeya' ? 1 : 0);
    assert.deepEqual(game.prompts.map(prompt => prompt.reason), plan.steps.slice(0, 3).map(step => step.reason));
    assert.equal(game.players[1].hp, 5);
    assert.equal(game.players[2].hp, heroId === 'kaeya' ? 3 : 4);
    assert.equal(game.players[4].hp, heroId === 'kaeya' ? 3 : 4);
  });
}

test('borrowed-weapon and chain plans agree with their dependent target prompts', async () => {
  const game = targetingGame();
  const borrow = game.card('借刀杀人');
  game.players[1].equipZone[EquipmentType.Weapon] = game.card('寒冰剑');
  const borrowPlan = game.effects.getPlayTargetPlan(borrow, game.source)!;
  game.replies.push(1, 3);
  assert.equal(await game.effects.handleActivePlay(borrow, game.source), true);
  assert.deepEqual(game.prompts[0].targets, borrowPlan.steps[0].validTargets);
  assert.deepEqual(game.prompts[1].targets, borrowPlan.dependentTargets![1]);
  assert.equal(game.source.handCards[0].name, '寒冰剑');

  game.prompts.length = 0;
  const chain = game.card('铁索连环');
  const chainPlan = game.effects.getPlayTargetPlan(chain, game.source)!;
  game.replies.push(0, 4);
  assert.equal(await game.effects.handleActivePlay(chain, game.source), true);
  assert.deepEqual(game.prompts[0].targets, chainPlan.steps[0].validTargets);
  assert.deepEqual(game.prompts[1].targets, chainPlan.steps[1].validTargets.filter(id => id !== 0));
  assert.equal(game.source.isChained, true);
  assert.equal(game.players[4].isChained, true);
  assert.equal(game.players[1].isChained, false);
});

test('human Fire Attack can target another player with a hand without an AI enemy classifier', async () => {
  const game = targetingGame();
  game.players[2].handCards = [game.card('闪')];
  const fire = game.card('火攻');
  const plan = game.effects.getPlayTargetPlan(fire, game.source)!;
  assert.deepEqual(plan.steps[0].validTargets, [2]);
  game.replies.push(2);
  assert.equal(await game.effects.handleActivePlay(fire, game.source), true);
  assert.deepEqual(game.prompts[0].targets, plan.steps[0].validTargets);
});
