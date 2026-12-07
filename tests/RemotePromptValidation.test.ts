import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { RemotePlayerDriver } from '../server/RemotePlayerDriver';
import { createPlayer } from '../src/core/Player';
import { createCard } from '../src/core/Card';
import { CARD_DATA } from '../src/data/CardData';
import { getContentCatalog } from '../src/data/heroes';
import { EquipmentType, GenderType, SuitType, type Card, type GameContextSnapshot } from '../src/core/types';

class Socket extends EventEmitter {
  prompts: any[] = [];
  override emit(event: string, ...args: any[]) {
    if (event === 'prompt') this.prompts.push(args[0]);
    return super.emit(event, ...args);
  }
  reply(result: unknown) { this.emit('prompt_response', { requestId: this.prompts.at(-1).requestId, result }); }
}

let nextId = 950_000;
const card = (name: string, suit = SuitType.Spade): Card => ({
  ...createCard(CARD_DATA.find(value => value.Name === name)!), id: nextId++, suit,
});
function fixture(hero = 'jean') {
  const socket = new Socket();
  const self = createPlayer(0, 'self', hero, hero, GenderType.Female, 5);
  const other = createPlayer(1, 'other', 'kaeya', '凯亚', GenderType.Male, 5);
  const ctx = { players: [self, other], currentPlayerId: 0 } as GameContextSnapshot;
  const authorized = new Set<number>();
  const driver = new RemotePlayerDriver(0, socket as any, undefined, () => authorized);
  return { socket, self, other, ctx, authorized, driver };
}

test('response IDs resolve to canonical server cards and forged card attributes never reach rules', async () => {
  const g = fixture();
  try {
    const physical = card('闪', SuitType.Heart); g.self.handCards = [physical];
    const pending = g.driver.promptResponse(g.self, '闪', g.ctx);
    g.socket.reply({ id: physical.id, name: '杀', suit: SuitType.Club, number: 999,
      isVirtual: true, cardSource: { id: 9 }, _originalCard: { id: -1 } });
    const actual = await pending;
    assert.equal(actual, physical);
    assert.equal(actual.name, '闪'); assert.equal(actual.suit, SuitType.Heart);
    assert.equal(actual.isVirtual, false);
    assert.deepEqual(g.self.handCards, [physical], 'the driver validates; the rule engine consumes once');
  } finally { g.driver.dispose(); }
});

test('responses reject foreign IDs, illegal native cards, stale ownership and cards never offered', async t => {
  for (const scenario of ['invented', 'wrong-name', 'foreign', 'authorized-shared', 'removed', 'added-late', 'string-id', 'array']) {
    await t.test(scenario, async () => {
      const g = fixture();
      try {
        const dodge = card('闪'), slash = card('杀'), foreign = card('闪');
        g.self.handCards = [dodge, slash]; g.other.handCards = [foreign];
        if (scenario === 'authorized-shared') g.authorized.add(g.other.id);
        const pending = g.driver.promptResponse(g.self, '闪', g.ctx);
        let reply: unknown = { id: dodge.id };
        if (scenario === 'invented') reply = { id: nextId++ };
        if (scenario === 'wrong-name') reply = { id: slash.id, name: '闪' };
        if (scenario === 'foreign' || scenario === 'authorized-shared') reply = { id: foreign.id };
        if (scenario === 'removed') g.self.handCards = [slash];
        if (scenario === 'added-late') { const late = card('闪'); g.self.handCards.push(late); reply = { id: late.id }; }
        if (scenario === 'string-id') reply = { id: String(dodge.id) };
        if (scenario === 'array') reply = [dodge];
        g.socket.reply(reply);
        assert.equal(await pending, null);
        assert.deepEqual(g.other.handCards, [foreign]);
      } finally { g.driver.dispose(); }
    });
  }
});

test('database response conversions, elemental slash and suit responses remain legal and are rechecked', async () => {
  const g = fixture('nilou');
  try {
    const black = card('桃', SuitType.Club), red = card('桃', SuitType.Diamond), fire = card('火杀', SuitType.Heart);
    g.self.handCards = [black, red, fire]; g.ctx.nilouStance = '水环';
    const converted = g.driver.promptResponse(g.self, '闪', g.ctx); g.socket.reply({ id: black.id });
    assert.equal(await converted, black);
    const revoked = g.driver.promptResponse(g.self, '闪', g.ctx); g.ctx.nilouStance = '水月'; g.socket.reply({ id: black.id });
    assert.equal(await revoked, null);
    const slash = g.driver.promptResponse(g.self, '杀', g.ctx); g.socket.reply({ id: fire.id });
    assert.equal(await slash, fire);
    const suit = g.driver.promptResponse(g.self, '花色:♦:Diamond', g.ctx); g.socket.reply({ id: red.id });
    assert.equal(await suit, red);
    const wrongSuit = g.driver.promptResponse(g.self, '花色:♦:Diamond', g.ctx); g.socket.reply({ id: black.id, suit: SuitType.Diamond });
    assert.equal(await wrongSuit, null);
  } finally { g.driver.dispose(); }
});

test('all boolean prompts require the literal true rather than truthy strings or objects', async () => {
  const g = fixture();
  const starts = [() => g.driver.promptYesNo('确认'), () => g.driver.promptMagicGuess(g.self, g.ctx),
    () => g.driver.promptArmorTrigger(g.self, '八卦阵', g.ctx), () => g.driver.promptWeaponEffect(g.self, '寒冰剑', g.ctx),
    () => g.driver.promptNullification(g.self, g.ctx)];
  g.self.handCards = [card('无懈可击')];
  try {
    for (const start of starts) {
      for (const invalid of ['false', 'true', 1, {}, [], null]) {
        const pending = start(); g.socket.reply(invalid); assert.equal(await pending, false);
      }
      const accepted = start(); g.socket.reply(true); assert.equal(await accepted, true);
    }
    const removed = g.driver.promptNullification(g.self, g.ctx); g.self.handCards = []; g.socket.reply(true);
    assert.equal(await removed, false);
    const absent = g.driver.promptNullification(g.self, g.ctx); g.socket.reply(true); assert.equal(await absent, false);
  } finally { g.driver.dispose(); }
});

test('targets only accept current advertised integer IDs, including queued target plans', async () => {
  const g = fixture();
  try {
    for (const invalid of ['1', 0, 99, {}, [1], NaN, 1.5]) {
      const pending = g.driver.promptTarget(g.self, [1], '杀', g.ctx); g.socket.reply(invalid);
      assert.equal(await pending, null);
    }
    const offered = [1];
    const removed = g.driver.promptTarget(g.self, offered, '杀', g.ctx); offered.length = 0; g.socket.reply(1);
    assert.equal(await removed, null);
    const valid = g.driver.promptTarget(g.self, [1], '杀', g.ctx); g.socket.reply(1); assert.equal(await valid, 1);
    g.self.handCards = [card('杀')];
    const play = g.driver.promptPlayCard(g.self, g.ctx); g.socket.reply({ cardIndex: 0, targets: [{ reason: '杀', targetId: 99 }] });
    assert.equal(await play, 0);
    const target = g.driver.promptTarget(g.self, [1], '杀', g.ctx); g.socket.reply(1); assert.equal(await target, 1);
  } finally { g.driver.dispose(); }
});

test('play indices retain the advertised physical card and only advertised active skills can be requested', async () => {
  const g = fixture();
  try {
    const first = card('杀'), second = card('闪'); g.self.handCards = [first, second];
    const stale = g.driver.promptPlayCard(g.self, g.ctx); g.self.handCards.reverse(); g.socket.reply(0);
    assert.equal(await stale, -1);
    for (const invalid of [{ skillId: 'invented' }, { cardIndex: '0' }, -3, -4, 10, { cardIndex: 0, skillId: 'invented' }]) {
      const pending = g.driver.promptPlayCard(g.self, g.ctx); g.socket.reply(invalid); assert.equal(await pending, -1);
      assert.equal(g.driver.takeActiveSkillRequest(), null);
    }
    g.ctx.activeSkills = [{ id: 'authorized-skill', name: '技能', description: '说明' }];
    const skill = g.driver.promptPlayCard(g.self, g.ctx); g.socket.reply({ skillId: 'authorized-skill' });
    assert.equal(await skill, -3); assert.equal(g.driver.takeActiveSkillRequest(), 'authorized-skill');
    assert.equal(g.driver.takeActiveSkillRequest(), null);
    const revoked = g.driver.promptPlayCard(g.self, g.ctx); g.ctx.activeSkills = []; g.socket.reply({ skillId: 'authorized-skill' });
    assert.equal(await revoked, -1);
  } finally { g.driver.dispose(); }
});

test('zone selection rejects invalid regions, indices and equipment or judgements replaced during a prompt', async () => {
  const g = fixture();
  try {
    const armor = card('八卦阵'); g.other.equipZone[EquipmentType.Armor] = armor;
    const judge = card('乐不思蜀'); g.other.judgeZone = [judge]; g.other.handCards = [card('桃')];
    for (const invalid of [{ zone: 'hand', index: 1 }, { zone: 'deck', index: 0 }, { zone: 'equip', index: 2 },
      { zone: 'judge', index: '0' }, { zone: 'judge', index: -1 }, null, [], { zone: 'equip', index: 0.5 }]) {
      const pending = g.driver.promptZone(g.self, 1, g.ctx); g.socket.reply(invalid); assert.equal(await pending, null);
    }
    for (const zone of ['hand', 'equip', 'judge']) {
      const pending = g.driver.promptZone(g.self, 1, g.ctx); g.socket.reply({ zone, index: 0 });
      assert.deepEqual(await pending, { zone, index: 0 });
    }
    const replaced = g.driver.promptZone(g.self, 1, g.ctx);
    g.other.equipZone[EquipmentType.Armor] = card('仁王盾'); g.socket.reply({ zone: 'equip', index: 0 });
    assert.equal(await replaced, null);
    const removed = g.driver.promptZone(g.self, 1, g.ctx); g.other.judgeZone = []; g.socket.reply({ zone: 'judge', index: 0 });
    assert.equal(await removed, null);
    assert.equal(await g.driver.promptZone(g.self, 999, g.ctx), null);
  } finally { g.driver.dispose(); }
});

test('composite and multi-discard costs require distinct, current, allowed physical cards', async () => {
  const g = fixture();
  try {
    g.self.handCards = [card('杀'), card('闪'), card('桃')];
    g.self.equipZone[EquipmentType.Weapon] = card('贯石斧');
    g.self.equipZone[EquipmentType.Armor] = card('八卦阵');
    for (const invalid of [[0, 0], [0], [0, 1, 2], ['0', 1], [-1, 0], [0, 10], {}]) {
      const pending = g.driver.promptZhanBa(g.self, g.ctx); g.socket.reply(invalid); assert.equal(await pending, null);
    }
    const valid = g.driver.promptZhanBa(g.self, g.ctx); g.socket.reply([2, 0]); assert.deepEqual(await valid, [2, 0]);
    const stale = g.driver.promptZhanBa(g.self, g.ctx); g.self.handCards.reverse(); g.socket.reply([0, 1]);
    assert.equal(await stale, null);
    const axeId = g.self.equipZone[EquipmentType.Weapon]!.id;
    g.ctx.discardPrompt = { excludedCardIds: [axeId] };
    for (const invalid of [[0, 0], [0, 3], [0, 99], ['0', 1], [0], [0, 1, 2]]) {
      const pending = g.driver.promptDiscardMulti!(g.self, 2, g.ctx); g.socket.reply(invalid); assert.deepEqual(await pending, []);
    }
    const armor = g.driver.promptDiscardMulti!(g.self, 2, g.ctx); g.socket.reply([0, 4]); assert.deepEqual(await armor, [0, 4]);
    g.ctx.discardPrompt = { handOnly: true };
    const handOnly = g.driver.promptDiscardMulti!(g.self, 1, g.ctx); g.socket.reply([4]); assert.deepEqual(await handOnly, []);
    const current = g.driver.promptDiscardMulti!(g.self, 1, g.ctx); g.socket.reply([1]); assert.deepEqual(await current, [1]);
  } finally { g.driver.dispose(); }
});

test('single-card selectors do not accept a newly eligible card or a target hand shifted since the prompt', async () => {
  const g = fixture();
  try {
    g.self.handCards = [card('杀', SuitType.Club), card('闪', SuitType.Heart)];
    const select = g.driver.promptSelectCard!(g.self, '选择红桃', value => value.suit === SuitType.Heart, g.ctx);
    g.self.handCards[0].suit = SuitType.Heart; g.socket.reply(0); assert.equal(await select, -1);
    g.other.handCards = [card('杀'), card('闪')];
    for (const invalid of ['0', 99, -2, {}, [0]]) {
      const pending = g.driver.promptRansackHand!(g.self, 1, g.ctx); g.socket.reply(invalid); assert.equal(await pending, -1);
    }
    const stale = g.driver.promptRansackHand!(g.self, 1, g.ctx); g.other.handCards.reverse(); g.socket.reply(0);
    assert.equal(await stale, -1);
    const current = g.driver.promptRansackHand!(g.self, 1, g.ctx); g.socket.reply(1); assert.equal(await current, 1);
  } finally { g.driver.dispose(); }
});

test('forced single-card choices use bounded server defaults and enum choices never return arbitrary strings', async () => {
  const g = fixture();
  try {
    g.self.handCards = [card('杀'), card('闪')];
    for (const method of [() => g.driver.promptDiscard(g.self, g.ctx), () => g.driver.promptShowCard(g.self, g.ctx),
      () => g.driver.promptAmazingGrace(g.self, g.self.handCards, g.ctx)]) {
      const pending = method(); g.socket.reply({ index: 999 }); assert.equal(await pending, 0);
      const valid = method(); g.socket.reply(1); assert.equal(await valid, 1);
    }
    const chain = g.driver.promptIronChainMode(g.self, g.ctx); g.socket.reply('invented'); assert.equal(await chain, 'recast');
    const draw = g.driver.promptGenderWeapon(g.self, '敌人', g.ctx); g.socket.reply('invented'); assert.equal(await draw, 'discard');
    const suit = g.driver.promptSuit(1, 2); g.socket.reply('None'); assert.equal(await suit, null);
    const metaphor = g.driver.promptMetaphor(); g.socket.reply('杀'); assert.equal(await metaphor, null);
    const magic = g.driver.promptMetaphor(); g.socket.reply('无中生有'); assert.equal(await magic, '无中生有');
    const hp = g.driver.promptVentiFree(g.self); g.socket.reply(99999); assert.equal(await hp, g.self.maxHp);
    const validHp = g.driver.promptVentiFree(g.self); g.socket.reply(7); assert.equal(await validHp, 7);
    g.self.handCards = [];
    const empty = g.driver.promptShowCard(g.self, g.ctx); g.socket.reply(0); assert.equal(await empty, -1);
  } finally { g.driver.dispose(); }
});

test('state-free skill validation uses the pinned match catalog rather than a newly published definition', async () => {
  const catalog = structuredClone(getContentCatalog());
  const definition = catalog.rules.program.body.find(node => node.id?.name === 'getMetaphorCardNames')!;
  definition.body.body = [{ type: 'ReturnStatement', argument: { type: 'ArrayExpression', elements: [{ type: 'Literal', value: '本局专用锦囊' }] } }];
  const socket = new Socket();
  const driver = new RemotePlayerDriver(0, socket as any, undefined, undefined, catalog);
  try {
    const accepted = driver.promptMetaphor(); socket.reply('本局专用锦囊'); assert.equal(await accepted, '本局专用锦囊');
    const latest = driver.promptMetaphor(); socket.reply('无中生有'); assert.equal(await latest, null);
  } finally { driver.dispose(); }
});
