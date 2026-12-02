import test from 'node:test';
import assert from 'node:assert/strict';
import { EventBus } from '../src/core/EventBus';
import { DeckManager } from '../src/core/DeckManager';
import { SkillManager } from '../src/core/skills/SkillManager';
import { DamageSystem } from '../src/core/DamageSystem';
import { EquipEffectManager } from '../src/core/EquipEffectManager';
import { CardEffectManager } from '../src/core/CardEffectManager';
import { GameFlowController } from '../src/core/GameFlowController';
import { createPlayer } from '../src/core/Player';
import { createCard } from '../src/core/Card';
import { CARD_DATA } from '../src/data/CardData';
import { EquipmentType, GameEvent, GenderType, RoleType, SuitType, type IPlayerDriver } from '../src/core/types';

let nextCardId = 130_000;
function card(name = '杀') { return { ...createCard(CARD_DATA.find(c => c.Name === name)!), id: nextCardId++ }; }
function setup(heroIds = ['chasca', 'jean', 'albedo', 'kazuha']) {
  const players = heroIds.map((hero, id) => createPlayer(id, hero, hero, hero, GenderType.None, 5));
  players.forEach((p, i) => { p.role = i === 2 ? RoleType.Monarch : i === 0 ? RoleType.Minister : RoleType.Rebel; });
  const drivers = new Map(players.map(p => [p.id, {
    promptYesNo: async () => false, promptResponse: async () => null,
    promptNullification: async () => false, promptPlayCard: async () => -1,
    promptSelectCard: async (state: any, _title: string, filter: (c: any) => boolean) => state.handCards.findIndex(filter),
    promptTarget: async (_state: unknown, ids: number[]) => ids.find(id => id === 2) ?? ids[0] ?? null,
    promptDiscard: async () => 0,
  } as unknown as IPlayerDriver]));
  const bus = new EventBus(), deck = new DeckManager(bus);
  deck.drawPile = Array.from({ length: 20 }, () => card('闪'));
  const damage = new DamageSystem(deck, bus, drivers, players);
  const equip = new EquipEffectManager(deck, bus, damage, drivers, players);
  const effects = new CardEffectManager(deck, bus, damage, equip, drivers, players);
  const skills = new SkillManager(deck, bus, damage, drivers, players);
  effects.skillManager = skills as any; damage.skillManager = skills as any; skills.cardEffectManager = effects;
  const flow = new GameFlowController(players, deck, bus, effects, damage, equip, drivers);
  flow.skillManager = skills as any; flow.aiActionDelayMs = 0;
  const logs: any[] = [], events: any[] = [];
  bus.on(GameEvent.Log, e => logs.push(e.data));
  for (const type of [GameEvent.CardStolen, GameEvent.CardDismantled, GameEvent.CardDiscarded]) bus.on(type, e => events.push(e));
  return { players, drivers, bus, deck, damage, equip, effects, skills, flow, logs, events, ctx: (id: number) => flow.buildContext(id) };
}
async function markedTurn(g: ReturnType<typeof setup>) {
  g.skills.getData(0).chascaMediateTarget = 1;
  g.skills.resetTurnFlags(1);
  await g.skills.onTurnStart(g.players[1], g.ctx(1));
}
async function playOne(g: ReturnType<typeof setup>, hand: ReturnType<typeof card>[]) {
  const source = g.players[1]; source.handCards = hand;
  let decisions = 0;
  g.drivers.get(1)!.promptPlayCard = async () => decisions++ === 0 ? 0 : -1;
  await g.flow.playPhase(source);
}

test('cancelled Mediation keeps its cost card out of discard and leaves the use available', async () => {
  const g = setup(), held = card(); g.players[0].handCards = [held];
  g.drivers.get(0)!.promptTarget = async () => null;
  assert.equal(await g.skills.chascaMediate(g.players[0], g.ctx(0)), false);
  assert.deepEqual(g.players[0].handCards, [held]); assert.deepEqual(g.deck.discardPile, []);
  assert.equal(Boolean(g.skills.getData(0).chascaMediateUsed), false);
});

for (const name of ['杀', '决斗']) test(`Mediation follows a real ${name} play: one pre-effect damage and physical card recovery`, async () => {
  const g = setup(), used = card(name); await markedTurn(g);
  await playOne(g, [used]);
  assert.equal(g.players[1].hp, 4);
  assert.equal(g.players[2].hp, 4);
  assert.deepEqual(g.players[0].handCards, [used]);
  assert.equal(g.deck.discardPile.includes(used), false);
  g.deck.sendToDiscard(used, undefined, g.players[1]);
  assert.deepEqual(g.players[0].handCards, [used], 'repeated cleanup cannot duplicate or discard an already claimed card');
  assert.equal(g.deck.discardPile.includes(used), false);
});

test('Mediation survives the marked turn start, expires at its end, and ignores off-turn responses', async () => {
  const g = setup(); await markedTurn(g);
  assert.equal(g.skills.getData(0).chascaMediateTarget, 1);
  await g.skills.onTurnEnd(g.players[1], g.ctx(1));
  assert.equal(g.skills.getData(0).chascaMediateTarget, undefined);
  g.skills.getData(0).chascaMediateTarget = 1;
  await g.skills.onTurnStart(g.players[3], g.ctx(3));
  assert.equal(await g.skills.chascaMediateOnSlashOrDuel(g.players[1]), false);
  assert.equal(g.players[1].hp, 5);
  const response = card(); response.cardSource = g.players[1];
  g.deck.sendToDiscard(response);
  assert.equal(g.players[0].handCards.includes(response), false);
  assert.equal(g.deck.discardPile.includes(response), true);
});

test('cancelled target selection causes no Mediation damage and returns the original card', async () => {
  const g = setup(), held = card(); await markedTurn(g);
  g.drivers.get(1)!.promptTarget = async () => null;
  await playOne(g, [held]);
  assert.equal(g.players[1].hp, 5); assert.deepEqual(g.players[1].handCards, [held]);
  assert.deepEqual(g.players[0].handCards, []); assert.deepEqual(g.deck.discardPile, []);
});

test('a multi-target Slash pays Mediation once rather than once per target', async () => {
  const g = setup(), used = card(); await markedTurn(g);
  g.players[1].equipZone[EquipmentType.Weapon] = card('方天画戟');
  const targets = [2, 3, null]; g.drivers.get(1)!.promptTarget = async () => targets.shift() ?? null;
  await playOne(g, [used]);
  assert.equal(g.players[1].hp, 4); assert.equal(g.players[2].hp, 4); assert.equal(g.players[3].hp, 4);
  assert.deepEqual(g.players[0].handCards, [used]);
});

test('a converted Slash recovers its physical red card and a composite Slash recovers its materials', async () => {
  const g = setup(['chasca', 'nilou', 'albedo', 'kazuha']); await markedTurn(g);
  g.skills.getData(1).nilouStance = '水月';
  const peach = { ...card('桃'), suit: SuitType.Heart }; await playOne(g, [peach]);
  assert.deepEqual(g.players[0].handCards, [peach]); assert.equal(g.players[1].hp, 4);

  const h = setup(); await markedTurn(h);
  h.players[1].equipZone[EquipmentType.Weapon] = card('丈八蛇矛');
  const materials = [card('桃'), card('闪')]; h.players[1].handCards = [...materials];
  let choices = 0;
  h.drivers.get(1)!.promptPlayCard = async () => choices++ === 0 ? -2 : -1;
  h.drivers.get(1)!.promptZhanBa = async () => [0, 1];
  await h.flow.playPhase(h.players[1]);
  assert.deepEqual(h.players[0].handCards, materials); assert.equal(h.players[1].hp, 4);
  assert.ok(materials.every(c => !h.deck.discardPile.includes(c)));
});

test('discard-phase Slash recovery uses the discarding player rather than a stale card source', async () => {
  const g = setup(); await markedTurn(g); g.players[1].hp = 2;
  const used = card(); used.cardSource = g.players[3];
  g.players[1].handCards = [used, card('桃'), card('闪')];
  await g.flow.discardPhase(g.players[1]);
  assert.deepEqual(g.players[0].handCards, [used]); assert.equal(g.players[1].handCards.length, 2);
  assert.equal(g.deck.discardPile.includes(used), false);
});

test('Mediation death interrupts the pending attack without duplicating its physical card', async () => {
  const g = setup(), used = card(); await markedTurn(g); g.players[1].hp = 1;
  await playOne(g, [used]);
  assert.equal(g.players[1].isDead, true); assert.equal(g.players[2].hp, 5);
  assert.equal(g.deck.discardPile.filter(c => c.id === used.id).length, 1);
  assert.equal(g.players.some(p => p.handCards.includes(used)), false);
});

test('a recovered card can be played normally later instead of being swallowed by its old recovery marker', async () => {
  const g = setup(), used = card(); await markedTurn(g); await playOne(g, [used]);
  assert.deepEqual(g.players[0].handCards, [used]);
  await g.skills.onTurnStart(g.players[0], g.ctx(0));
  let choices = 0;
  g.drivers.get(0)!.promptPlayCard = async () => choices++ === 0 ? 0 : -1;
  await g.flow.playPhase(g.players[0]);
  assert.equal(g.players[0].handCards.includes(used), false);
  assert.equal(g.deck.discardPile.filter(c => c === used).length, 1);
});

test('the marked player may respond with Slash in their own turn without extra damage and the physical Slash is recovered', async () => {
  const g = setup(), response = card(); await markedTurn(g);
  g.players[1].handCards = [response];
  g.drivers.get(1)!.promptResponse = async () => response;
  assert.equal(await g.damage.askForResponse(g.players[1], '杀', null, g.players[2], g.drivers.get(1)!), response);
  assert.equal(g.players[1].hp, 5, 'responding with Slash is distinct from actively using one');
  assert.deepEqual(g.players[0].handCards, [response]);
  assert.equal(g.deck.discardPile.includes(response), false);
});

test('a Slash spent as a character skill cost is recovered from its real owner even with no cardSource', async () => {
  const g = setup(['chasca', 'nahida', 'albedo', 'kazuha']), cost = card(); await markedTurn(g);
  g.players[1].handCards = [cost];
  g.drivers.get(1)!.promptYesNo = async () => true;
  assert.equal(cost.cardSource, null);
  assert.equal(await g.skills.nahidaCage(g.players[1], card('决斗')), true);
  assert.deepEqual(g.players[0].handCards, [cost]);
  assert.equal(g.deck.discardPile.includes(cost), false);
});

test('a forced hand discard attributes the Slash to the victim rather than the weapon user', async () => {
  const g = setup(), discarded = card(); await markedTurn(g);
  g.players[0].gender = GenderType.Male; g.players[1].gender = GenderType.Female;
  g.players[0].equipZone[EquipmentType.Weapon] = card('雌雄双股剑');
  g.players[1].handCards = [discarded];
  g.drivers.get(1)!.promptGenderWeapon = async () => 'discard';
  await g.equip.handleWeaponBeforeDodge(g.players[0], g.players[1]);
  assert.deepEqual(g.players[0].handCards, [discarded]);
  assert.deepEqual(g.players[1].handCards, []);
  assert.equal(g.deck.discardPile.includes(discarded), false);
});

test('Nahida resolving the same Duel twice pays Mediation once for the physical use', async () => {
  const g = setup(['chasca', 'nahida', 'albedo', 'kazuha']), duel = card('决斗'); await markedTurn(g);
  g.drivers.get(1)!.promptYesNo = async () => true;
  await playOne(g, [duel, card('桃')]);
  assert.equal(g.players[1].hp, 4);
  assert.equal(g.players[2].hp, 3);
  assert.deepEqual(g.players[0].handCards, [duel]);
});

test('cancelling composite Slash targets restores even a Slash material without premature recovery', async () => {
  const g = setup(); await markedTurn(g);
  g.players[1].equipZone[EquipmentType.Weapon] = card('丈八蛇矛');
  const materials = [card('杀'), card('桃')]; g.players[1].handCards = [...materials];
  let choices = 0;
  g.drivers.get(1)!.promptPlayCard = async () => choices++ === 0 ? -2 : -1;
  g.drivers.get(1)!.promptZhanBa = async () => [0, 1];
  g.drivers.get(1)!.promptTarget = async () => null;
  await g.flow.playPhase(g.players[1]);
  assert.deepEqual(g.players[1].handCards, materials);
  assert.deepEqual(g.players[0].handCards, []);
  assert.equal(g.players[1].hp, 5);
  assert.deepEqual(g.deck.discardPile, []);
});

async function alchemy(g: ReturnType<typeof setup>, equipType = EquipmentType.Weapon, targetId = 1) {
  const player = g.players[2], materials = [card(equipType === EquipmentType.Weapon ? '杀' : '闪'), card(equipType === EquipmentType.Weapon ? '杀' : '闪')];
  player.handCards = [...materials]; const indices = [0, 1];
  g.drivers.get(2)!.promptSelectCard = async () => indices.shift() ?? -1;
  g.drivers.get(2)!.promptTarget = async () => targetId;
  assert.equal(await g.skills.executeActiveSkill(player, equipType === EquipmentType.Weapon ? 'albedo_alchemy_weapon' : 'albedo_alchemy_armor', g.ctx(2)), true);
  return { materials, virtual: g.players[targetId].equipZone[equipType]! };
}

test('Alchemy keeps its first material in the equipment and discards the second as a real card', async () => {
  const g = setup(), { materials, virtual } = await alchemy(g);
  assert.deepEqual(g.players[2].handCards, []);
  assert.equal((virtual as any)._originalCard, materials[0]);
  assert.deepEqual(g.deck.discardPile, [materials[1]]);
  assert.equal(materials[1].isVirtual, false);
  g.deck.sendToDiscard(virtual); g.deck.sendToDiscard(virtual);
  assert.equal(g.deck.discardPile.filter(c => c.id === materials[0].id).length, 1);
  assert.ok(g.deck.discardPile.every(c => !c.isVirtual));
});

for (const equipType of [EquipmentType.Weapon, EquipmentType.Armor]) test(`replacing Alchemy ${equipType} restores only its first material once`, async () => {
  const g = setup(), { materials, virtual } = await alchemy(g, equipType);
  const replacement = card(equipType === EquipmentType.Weapon ? '青缸剑' : '八卦阵');
  g.equip.handleEquipPlay(replacement, g.players[1]);
  assert.equal(g.players[1].equipZone[equipType], replacement);
  assert.equal(g.deck.discardPile.filter(c => c.id === materials[0].id).length, 1);
  assert.equal(g.deck.discardPile.includes(virtual), false);
});

for (const steal of [false, true]) test(`${steal ? 'Snatch' : 'Dismantle'} removes virtual equipment and restores the material without transferring the virtual card`, async () => {
  const g = setup(), { materials, virtual } = await alchemy(g);
  g.players[1].handCards = [card('桃')];
  g.drivers.get(0)!.promptZone = async () => ({ zone: 'equip', index: 0 });
  assert.equal(await g.effects.performRansack(g.players[0], g.players[1], card('过河拆桥'), steal), null);
  assert.equal(g.players[1].equipZone[EquipmentType.Weapon], null);
  assert.equal(g.players[0].handCards.includes(virtual), false); assert.equal(g.players[1].handCards.length, 1);
  assert.equal(g.deck.discardPile.filter(c => c.id === materials[0].id).length, 1);
  assert.equal(g.events.some(e => e.type === GameEvent.CardStolen), false);
});

test('Borrowed Weapon and death equipment collection cannot put an Alchemy wrapper into a hand', async () => {
  const g = setup(), { materials, virtual } = await alchemy(g);
  const targets = [1, 2]; g.drivers.get(0)!.promptTarget = async () => targets.shift() ?? null;
  assert.equal(await g.effects.executeBorrowWeapon(card('借刀杀人'), g.players[0]), true);
  assert.equal(g.players[1].equipZone[EquipmentType.Weapon], null);
  assert.equal(g.players[0].handCards.includes(virtual), false);
  assert.equal(g.deck.discardPile.filter(c => c.id === materials[0].id).length, 1);
  const h = setup(['hutao', 'jean', 'albedo', 'kazuha']);
  const alchemized = await alchemy(h);
  h.players[1].isDead = true; h.skills.onHutaoRebirthEquip(h.players[1]);
  assert.equal(h.players[0].handCards.includes(alchemized.virtual), false);
  assert.equal(h.deck.discardPile.filter(c => c.id === alchemized.materials[0].id).length, 1);
});

test('death cleanup restores an Alchemy material and normal virtual cards still stay out of discard', async () => {
  const g = setup(), { materials, virtual } = await alchemy(g);
  g.damage.executeDeath(g.players[1], g.players[0]);
  assert.equal(g.deck.discardPile.filter(c => c.id === materials[0].id).length, 1);
  assert.equal(g.deck.discardPile.includes(virtual), false);
  g.deck.sendToDiscard({ ...card(), isVirtual: true });
  assert.ok(g.deck.discardPile.every(c => !c.isVirtual));
});

test('cancelling Alchemy target selection preserves material order and its once-per-turn use', async () => {
  const g = setup(), materials = [card(), card()]; g.players[2].handCards = [...materials];
  const indices = [0, 1]; g.drivers.get(2)!.promptSelectCard = async () => indices.shift() ?? -1;
  g.drivers.get(2)!.promptTarget = async () => null;
  assert.equal(await g.skills.albedoAlchemyWeapon(g.players[2], g.ctx(2)), false);
  assert.deepEqual(g.players[2].handCards, materials); assert.deepEqual(g.deck.discardPile, []);
  assert.equal(Boolean(g.skills.getData(2).alchemyWeaponUsed), false);
});

test('a crafting replacement restores an Alchemy material without treating the replacement as a second material', async () => {
  const g = setup(), { materials, virtual } = await alchemy(g);
  const copy = card('桃'), template = card('诸葛连弩');
  g.skills.applyCraftCopy(copy, { slot: EquipmentType.Weapon, card: template });
  g.skills.equipCraftCopy(g.players[1], copy, EquipmentType.Weapon);
  assert.equal(g.players[1].equipZone[EquipmentType.Weapon], copy);
  assert.equal(g.deck.discardPile.filter(c => c === materials[0]).length, 1);
  g.deck.sendToDiscard(virtual);
  assert.equal(g.deck.discardPile.filter(c => c === materials[0]).length, 1);
});

test('Alchemy material restoration uses the current equipment holder and can be recovered only once', async () => {
  const g = setup(), { materials, virtual } = await alchemy(g); await markedTurn(g);
  g.equip.handleEquipPlay(card('诸葛连弩'), g.players[1]);
  assert.deepEqual(g.players[0].handCards, [materials[0]]);
  assert.equal(g.deck.discardPile.includes(materials[0]), false);
  g.deck.sendToDiscard(virtual);
  assert.deepEqual(g.players[0].handCards, [materials[0]]);
  assert.equal(g.deck.discardPile.includes(materials[0]), false);
});
