import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { serializeForPvpViewer } from '../server/PvpVisibility';
import { RemotePlayerDriver } from '../server/RemotePlayerDriver';
import { GameHost } from '../server/GameHost';
import { createPlayer } from '../src/core/Player';
import { createCard, getCardDetail } from '../src/core/Card';
import { CARD_DATA } from '../src/data/CardData';
import { EquipmentType, GameEvent, GenderType, RoleType, SuitType, type Card, type GameContextSnapshot, type IPlayerDriver } from '../src/core/types';
import { EventBus } from '../src/core/EventBus';
import { DeckManager } from '../src/core/DeckManager';
import { SkillManager } from '../src/core/skills/SkillManager';

let cardId = 810_000;
function card(name = '桃', number = 12): Card {
  return { ...createCard(CARD_DATA.find(c => c.Name === name)!), id: cardId++, number };
}
function players() {
  return ['zhongli', 'inev', 'kaeya'].map((hero, id) => {
    const player = createPlayer(id, hero, hero, hero, GenderType.None, 5);
    player.handCards = [card(), card('杀', 13)];
    player.role = [RoleType.Monarch, RoleType.Minister, RoleType.Rebel][id];
    return player;
  });
}
function noCard(value: unknown, held: Card) {
  assert.equal(JSON.stringify(value).includes(`"id":${held.id}`), false, 'private physical card identifiers must not be sent');
}

test('snapshots retain only the viewer hand and public hand counts, including nested prompt contexts', () => {
  const state = players();
  const input = { players: state, state: state[0], nested: { ctx: { players: state } } };
  const result = serializeForPvpViewer(input, 0);
  assert.deepEqual(result.players[0].handCards, state[0].handCards);
  for (const view of [result.players, result.nested.ctx.players]) for (const id of [1, 2]) {
    assert.equal(view[id].handCardCount, 2);
    assert.deepEqual(view[id].handCards, [{ hidden: true }, { hidden: true }]);
    state[id].handCards.forEach(held => noCard(result, held));
  }
  assert.equal(result.players[1].role, 'Unknown');
  assert.equal(state[1].role, RoleType.Minister);
  assert.equal(state[1].handCards[0].name, '桃', 'wire projection must not mutate the authoritative state');
});

test('public identities do not grant access to monarch or deceased hands', () => {
  const state = players(); state[1].isDead = true;
  const result = serializeForPvpViewer(state, 2);
  assert.equal(result[0].role, RoleType.Monarch);
  assert.equal(result[1].role, RoleType.Minister);
  assert.deepEqual(result[0].handCards, [{ hidden: true }, { hidden: true }]);
  assert.deepEqual(result[1].handCards, [{ hidden: true }, { hidden: true }]);
});

test('server authorization permits the exact shared hand and data-carried partner claims never authorize access', () => {
  const state = players();
  (state[0] as any)._contractPartnerId = 1;
  (state[1] as any)._contractPartnerId = 0;
  const untrustedClaim = serializeForPvpViewer({ players: state, authorizedHandPlayerIds: [1] }, 0);
  assert.deepEqual(untrustedClaim.players[1].handCards, [{ hidden: true }, { hidden: true }]);
  const authorized = serializeForPvpViewer({ players: state }, 0, new Set([1]));
  assert.deepEqual(authorized.players[1].handCards, state[1].handCards);
  assert.deepEqual(authorized.players[2].handCards, [{ hidden: true }, { hidden: true }]);
  assert.equal(authorized.players[1].role, 'Unknown', 'shared cards do not reveal identity');
});

test('draw events conceal all aliases of newly drawn cards from observers while retaining owner and authorized views', () => {
  const state = players(), held = state[1].handCards[0];
  held.cardSource = state[1];
  const input = { type: GameEvent.CardDrawn, data: { playerId: 1, count: 1, cards: [held], card: held, cardId: held.id,
    cardName: held.name, cardSuit: held.suit, cardNumber: held.number, players: state } };
  const observer = serializeForPvpViewer(input, 0);
  assert.equal(observer.data.count, 1);
  assert.deepEqual(observer.data.cards, [{ hidden: true }]);
  assert.deepEqual(observer.data.card, { hidden: true });
  assert.equal(observer.data.cardId, undefined);
  assert.equal(observer.data.cardName, undefined);
  noCard(observer, held);
  for (const view of [serializeForPvpViewer(input, 1), serializeForPvpViewer(input, 0, new Set([1]))]) {
    assert.equal(view.data.cards[0].id, held.id);
    assert.equal(view.data.cards[0].cardSource, null, 'cyclic owner links never reach JSON');
  }
});

test('private-hand transfers reveal cards only to participants or their server-authorized shared viewers', () => {
  const held = card();
  for (const zone of ['hand', undefined]) {
    const input = { type: GameEvent.CardStolen, data: { sourceId: 1, targetId: 2, zone, card: held,
      cardName: held.name, suit: held.suit, number: held.number, cardId: held.id } };
    const observer = serializeForPvpViewer(input, 0);
    assert.equal(observer.data.cardName, '手牌');
    assert.deepEqual(observer.data.card, { hidden: true });
    assert.equal(observer.data.suit, undefined); assert.equal(observer.data.number, undefined);
    noCard(observer, held);
    for (const participant of [1, 2]) assert.equal(serializeForPvpViewer(input, participant).data.card.id, held.id);
    assert.equal(serializeForPvpViewer(input, 0, new Set([2])).data.card.id, held.id);
  }
});

test('open equipment and judgement transfers remain public', () => {
  const held = card('八卦阵');
  for (const zone of ['equip', 'judge']) {
    const result = serializeForPvpViewer({ type: GameEvent.CardStolen, data: { sourceId: 1, targetId: 2, zone, card: held } }, 0);
    assert.equal(result.data.card.id, held.id);
  }
});

test('used, responded, discarded, revealed and table cards remain public', async t => {
  for (const type of [GameEvent.CardPlayed, GameEvent.CardResponded, GameEvent.CardDiscarded, GameEvent.CardEquipped,
    GameEvent.CardMovedToJudge, GameEvent.CardRevealed, GameEvent.CardsDealtToTable, GameEvent.JudgeResult]) await t.test(type, () => {
    const held = card();
    const view = serializeForPvpViewer({ type, data: { playerId: 1, card: held, cards: [held],
      cardName: held.name, suit: held.suit, number: held.number } }, 0);
    assert.equal(view.data.card.id, held.id);
    assert.equal(view.data.cards[0].number, held.number);
    assert.equal(view.data.cardName, held.name);
  });
});

test('private attached-card fields and virtual equipment materials never enter snapshots', () => {
  const state = players(), secret = card();
  state[1].equipZone[EquipmentType.Armor] = { ...card('八卦阵'), isVirtual: true, _originalCard: secret } as any;
  Object.assign(state[1], { knowledgeCards: [secret], mapleLeaves: [secret], kayeaMarkers: [secret], dilucMarkers: [secret],
    varkaLetters: [secret], mercenaryCards: [secret], springCard: secret, _nefurSecretMark: { cardName: secret.name, number: secret.number },
    secretMarkedCard: secret.name, attachedCardCount: 7 });
  const view = serializeForPvpViewer(state, 0);
  assert.equal(view[1].attachedCardCount, 7);
  assert.equal(view[1].equipZone.Armor.name, '八卦阵');
  for (const field of ['knowledgeCards', 'mapleLeaves', 'kayeaMarkers', 'dilucMarkers', 'varkaLetters', 'mercenaryCards', 'springCard', '_nefurSecretMark', 'secretMarkedCard']) assert.equal(view[1][field], undefined);
  assert.equal(view[1].equipZone.Armor._originalCard, undefined);
  noCard(view, secret);
});

test('hidden hands are never traversed and serializer ignores object-defined wire transforms', () => {
  const state = players();
  state[1].handCards = [Object.defineProperty({}, 'id', { enumerable: true, get() { assert.fail('hidden cards must not be inspected'); } }) as Card];
  const input = { players: state, toJSON() { return { private: 'must never run' }; } };
  const view = serializeForPvpViewer(input, 0);
  assert.deepEqual(view.players[1].handCards, [{ hidden: true }]);
  assert.equal(view.toJSON, undefined);
});

test('visibleTo applies to every event kind and nested event containers', () => {
  const held = card();
  for (const type of [GameEvent.Log, GameEvent.CardsDealtToTable, GameEvent.GraceCardPicked, GameEvent.GraceCompleted]) {
    const input = { type, data: { visibleTo: [1], cards: [held], message: 'private look' } };
    assert.equal(serializeForPvpViewer(input, 0), null);
    assert.equal(serializeForPvpViewer({ nested: input }, 0).nested, null);
    assert.equal(serializeForPvpViewer(input, 1).data.cards[0].id, held.id);
  }
});

test('real GameHost broadcasts retain own draws and expose only hand backs to other seats', async () => {
  const sockets = new Map(['a', 'b', 'c'].map(id => [id, new EventEmitter()]));
  const messages = new Map<string, any[]>([...sockets.keys()].map(id => [id, []]));
  const io = { sockets: { sockets }, to: (id: string) => ({ emit(name: string, data: any) { if (name === 'game_event') messages.get(id)!.push(data); } }) };
  const slots = [...sockets.keys()].map((token, index) => ({ index, token, heroId: ['zhongli', 'inev', 'kaeya'][index] }));
  const host = new GameHost('private-view', io as any, slots as any, 0, new Map(), new Map([...sockets.keys()].map(id => [id, id])));
  await host.initGame([]);
  try {
    const core = host as any;
    const held = card(); core.players[1].handCards = [held];
    core.eventBus.emit(GameEvent.CardDrawn, { playerId: 1, count: 1, cards: [held] });
    assert.equal(messages.get('b')![0].data.cards[0].id, held.id);
    for (const id of ['a', 'c']) {
      assert.deepEqual(messages.get(id)![0].data.cards, [{ hidden: true }]);
      assert.deepEqual(messages.get(id)![0].data.players[1].handCards, [{ hidden: true }]);
      noCard(messages.get(id), held);
    }
    core.eventBus.emit(GameEvent.Log, { visibleTo: [1], message: 'only the owner sees this' });
    assert.equal(messages.get('a')!.length, 1); assert.equal(messages.get('b')!.length, 2);
    core.eventBus.emit(GameEvent.CardPlayed, { playerId: 1, card: held });
    assert.equal(messages.get('a')!.at(-1).data.card.id, held.id);
  } finally { host.abort(); }
});

test('remote hand-zone and card-choice prompts keep foreign cards as back indices', async () => {
  class Socket extends EventEmitter {
    prompt: any;
    override emit(name: string, ...args: any[]) { if (name === 'prompt') this.prompt = args[0]; return super.emit(name, ...args); }
  }
  const socket = new Socket(), state = players();
  const driver = new RemotePlayerDriver(0, socket as any);
  const ctx = { players: state } as GameContextSnapshot;
  try {
    const pending = driver.promptRansackHand!(state[0], 1, ctx);
    assert.deepEqual(socket.prompt.data.ctx.players[1].handCards, [{ hidden: true }, { hidden: true }]);
    assert.equal(socket.prompt.data.ctx.players[0].handCards[0].id, state[0].handCards[0].id);
    socket.emit('prompt_response', { requestId: socket.prompt.requestId, result: 1 });
    assert.equal(await pending, 1);
  } finally { driver.dispose(); }
});

test('real Host and Remote views grant only a live reciprocal contract and revoke it when the rule stops applying', async () => {
  const socket = new EventEmitter();
  let prompt: any;
  socket.on('prompt', data => { prompt = data; });
  const io = { sockets: { sockets: new Map([['share-socket', socket]]) }, to: () => ({ emit() {} }) };
  const host = new GameHost('authorized-share', io as any,
    ['zhongli', 'jean', 'kaeya'].map((heroId, index) => ({ index, heroId, token: index === 0 ? 'share-token' : null })) as any,
    2, new Map(), new Map([['share-token', 'share-socket']]));
  await host.initGame([]);
  const core = host as any;
  const held = card(), privateThird = card('闪', 5);
  core.players[1].handCards = [held]; core.players[2].handCards = [privateThird];
  const actorData = core.skillManager.getData(0), partnerData = core.skillManager.getData(1);
  actorData.contractPartnerId = 1; partnerData.contractPartnerId = 0;
  try {
    let snapshot = host.getSanitizedPlayers(0);
    assert.equal(snapshot[1].handCards[0].id, held.id);
    assert.deepEqual(snapshot[2].handCards, [{ hidden: true }]);
    const pending = core.drivers.get(0).promptPlayCard(core.players[0], { players: core.players });
    assert.equal(prompt.data.ctx.players[1].handCards[0].id, held.id);
    assert.deepEqual(prompt.data.ctx.players[2].handCards, [{ hidden: true }]);
    socket.emit('prompt_response', { requestId: prompt.requestId, result: -1 });
    assert.equal(await pending, -1);

    delete partnerData.contractPartnerId;
    assert.deepEqual(host.getSanitizedPlayers(0)[1].handCards, [{ hidden: true }], 'one-sided claims do not authorize a hand');
    partnerData.contractPartnerId = 0;
    core.players[1].isDead = true;
    assert.deepEqual(host.getSanitizedPlayers(0)[1].handCards, [{ hidden: true }], 'death ends the shared view');
    core.players[1].isDead = false;
    core.skillManager._clorindeTroupeActive = true;
    assert.deepEqual(host.getSanitizedPlayers(0)[1].handCards, [{ hidden: true }], 'disabled skills grant no hand access');
    core.skillManager._clorindeTroupeActive = false;
    delete actorData.contractPartnerId;
    snapshot = host.getSanitizedPlayers(0);
    assert.deepEqual(snapshot[1].handCards, [{ hidden: true }]);
  } finally { host.abort(); }
});

function privateSkill(hero: string) {
  const state = [hero, 'jean', 'kaeya'].map((h, id) => createPlayer(id, h, h, h, GenderType.None, 5));
  const bus = new EventBus(), deck = new DeckManager(bus), events: any[] = [];
  const drivers = new Map(state.map(p => [p.id, { promptYesNo: async () => true, promptTarget: async () => 1,
    promptRansackHand: async () => 0 } as unknown as IPlayerDriver]));
  for (const type of Object.values(GameEvent)) bus.on(type, event => events.push(event));
  const skills = new SkillManager(deck, bus, {} as any, drivers, state);
  return { state, bus, deck, skills, events, ctx: { players: state, currentPlayerId: 0 } as GameContextSnapshot };
}

test('real Nefur Secret detail logs are visible only to the viewer and original card holder', async () => {
  const g = privateSkill('nefur'), held = card();
  g.state[1].handCards = [held];
  assert.equal(await g.skills.nefurSecret(g.state[0], g.ctx), true);
  const detail = g.events.find(event => event.type === GameEvent.Log && String(event.data.message).includes('并进行了标记'));
  assert.deepEqual(detail.data.visibleTo, [0, 1]);
  assert.equal(serializeForPvpViewer(detail, 2), null);
  assert.ok(serializeForPvpViewer(detail, 0).data.message.includes('秘闻'));
  assert.ok(serializeForPvpViewer(detail, 1).data.message.includes('秘闻'));
});

test('real Patrol viewing stays private while public Amazing Grace table cards remain public', { timeout: 3000 }, async () => {
  const g = privateSkill('tighnari');
  g.state.forEach(player => { player.role = RoleType.Minister; });
  const basic = card('杀', 13), hiddenKit = card('无中生有', 12), hiddenEquip = card('八卦阵', 11);
  g.deck.drawPile = [basic, hiddenKit, hiddenEquip];
  const completed = new Promise<void>(resolve => g.bus.on(GameEvent.GraceCompleted, () => resolve()));
  await g.skills.tighnariPatrol(g.state[0], g.ctx);
  await completed;
  const table = g.events.find(event => event.type === GameEvent.CardsDealtToTable);
  assert.deepEqual(table.data.visibleTo, [0]);
  assert.equal(serializeForPvpViewer(table, 1), null);
  assert.equal(serializeForPvpViewer(table, 2), null);
  assert.equal(serializeForPvpViewer(table, 0).data.cards.length, 3);
  assert.deepEqual(g.events.find(event => event.type === GameEvent.GraceCompleted).data.visibleTo, [0]);
  for (const event of g.events) {
    const observer = serializeForPvpViewer(event, 2);
    if (observer) {
      for (const hidden of [basic, hiddenKit, hiddenEquip]) noCard(observer, hidden);
      assert.equal(String(observer.data.message ?? '').includes('♠K'), false);
    }
  }
  assert.deepEqual(g.state[1].handCards, [basic]);
  assert.deepEqual(g.deck.drawPile, [hiddenKit, hiddenEquip]);
  assert.ok(g.events.some(event => event.type === GameEvent.Log && event.data.visibleTo?.includes(1)), 'the recipient receives the card detail');
  const publicTable = serializeForPvpViewer({ type: GameEvent.CardsDealtToTable, data: { cards: [basic] } }, 2);
  assert.equal(publicTable.data.cards[0].id, basic.id);
});

test('Heaven grants its highest card privately and broadcasts only the public result to observers', async () => {
  const g = privateSkill('ningguang');
  const highest = { ...card('杀', 13), suit: SuitType.Spade };
  const other = [{ ...card('无中生有', 9), suit: SuitType.Heart }, { ...card('八卦阵', 5), suit: SuitType.Diamond }];
  g.deck.drawPile = [highest, ...other];
  const answers = [SuitType.Spade, SuitType.Heart, SuitType.Club];
  (g.skills.drivers.get(1)! as any).promptSuit = async () => answers.shift();
  assert.equal(await g.skills.ningguangHeaven(g.state[0], g.ctx), true);
  assert.deepEqual(g.state[1].handCards, [highest]);
  assert.ok(other.every(held => g.deck.discardPile.includes(held)), 'public discarded cards still resolve normally');
  const detail = getCardDetail(highest);
  const views = (viewer: number) => g.events.map(event => serializeForPvpViewer(event, viewer)).filter(Boolean);
  for (const viewer of [0, 1]) assert.ok(views(viewer).some(event => String(event.data.message ?? '').includes(detail)), 'participants keep the actual card detail');
  const observer = views(2);
  assert.ok(observer.some(event => String(event.data.message ?? '').includes('获得其中点数最大的一张牌')));
  for (const event of observer) {
    noCard(event, highest);
    assert.equal(String(event.data.message ?? '').includes(detail), false, 'an undisclosed acquired hand card must not leak via summary text');
  }
});
