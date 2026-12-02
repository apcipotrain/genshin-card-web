import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { EventBus } from '../src/core/EventBus';
import { DeckManager } from '../src/core/DeckManager';
import { SkillManager } from '../src/core/skills/SkillManager';
import { createPlayer } from '../src/core/Player';
import { createCard } from '../src/core/Card';
import { CARD_DATA } from '../src/data/CardData';
import { GameEvent, GenderType, type GameEventData, type IPlayerDriver } from '../src/core/types';

function setup(heroId: string) {
  const players = [heroId, 'jean'].map((hero, index) => createPlayer(index, hero, hero, hero, GenderType.None, 5));
  const bus = new EventBus();
  const events: GameEventData[] = [];
  for (const event of [GameEvent.Log, GameEvent.CardDrawn, GameEvent.SkillVoicePlay]) bus.on(event, value => events.push(value));
  const deck = new DeckManager(bus);
  deck.drawPile = Array.from({ length: 8 }, () => createCard(CARD_DATA[0]));
  const questions: string[] = [];
  let answer = false;
  const driver = {
    promptYesNo: async (question: string) => { questions.push(question); return answer; },
    promptSelectCard: async () => 0,
    promptTarget: async () => null,
  } as unknown as IPlayerDriver;
  const drivers = new Map(players.map(player => [player.id, driver]));
  const skills = new SkillManager(deck, bus, {} as any, drivers, players);
  return { players, player: players[0], bus, deck, events, questions, driver, skills,
    answer(value: boolean) { answer = value; } };
}

test('高天 can be declined before drawing and asks again at a later damage trigger', async () => {
  const g = setup('venti');
  const top = [...g.deck.drawPile];
  await g.skills.onAfterDamaged(g.player, 1, null, g.players[1]);
  assert.equal(g.questions.length, 1);
  assert.match(g.questions[0], /高天/);
  assert.deepEqual(g.player.handCards, []);
  assert.deepEqual(g.deck.drawPile, top);
  assert.equal(g.events.length, 0, 'declining must not report a skill activation');
  g.answer(true);
  await g.skills.onAfterDamaged(g.player, 1, null, g.players[1]);
  assert.equal(g.questions.length, 2);
  assert.equal(g.player.handCards.length, g.skills.getEffectiveHandLimit(g.player));
  assert.equal(g.events.filter(event => event.type === GameEvent.SkillVoicePlay).length, 1);
});

test('高天 does not ask when the hand is already at its limit', async () => {
  const g = setup('venti');
  g.player.handCards = g.deck.drawPile.splice(0, g.skills.getEffectiveHandLimit(g.player));
  await g.skills.onAfterDamaged(g.player, 1, null, g.players[1]);
  assert.deepEqual(g.questions, []);
});

test('宫司 declines before revealing or removing the top three cards', async () => {
  const g = setup('yae');
  const top = [...g.deck.drawPile];
  let selections = 0;
  g.driver.promptSelectCard = async () => { selections++; return 0; };
  await g.skills.onAfterDamaged(g.player, 1, null, g.players[1]);
  assert.equal(g.questions.length, 1);
  assert.match(g.questions[0], /宫司/);
  assert.deepEqual(g.deck.drawPile, top);
  assert.deepEqual(g.player.handCards, []);
  assert.equal(selections, 0);
  assert.equal(g.events.length, 0);
});

test('宫司 performs its existing card selection only after the owner accepts', async () => {
  const g = setup('yae');
  const top = [...g.deck.drawPile];
  g.driver.promptYesNo = async (question: string) => {
    g.questions.push(question);
    return g.questions.length === 1;
  };
  await g.skills.onAfterDamaged(g.player, 1, null, g.players[1]);
  assert.match(g.questions[0], /是否发动【宫司】/);
  assert.equal(g.deck.drawPile[0], top[0]);
  assert.deepEqual(g.player.handCards, [top[1], top[2]]);
  assert.equal(g.events.filter(event => event.type === GameEvent.SkillVoicePlay).length, 1);
});

test('龙权 waits for the skill owner and declining leaves its once-per-turn use available', async () => {
  const g = setup('neuvillette');
  let answer!: (value: boolean) => void;
  g.driver.promptYesNo = (question: string) => {
    g.questions.push(question);
    return new Promise<boolean>(resolve => { answer = resolve; });
  };
  const judge = g.deck.drawPile[0];
  let complete = false;
  const pending = g.skills.onAfterJudge(g.players[1], judge, '乐不思蜀', true).then(() => { complete = true; });
  await setImmediate();
  assert.equal(complete, false, 'judge resolution must await the optional skill prompt');
  assert.match(g.questions[0], /龙权/);
  assert.equal(g.player.handCards.length, 0);
  assert.equal(Boolean(g.skills.getData(g.player.id).dragonUsedThisTurn), false);
  answer(false);
  await pending;
  assert.equal(Boolean(g.skills.getData(g.player.id).dragonUsedThisTurn), false);
  assert.equal(g.events.length, 0);
  g.driver.promptYesNo = async () => true;
  await g.skills.onAfterJudge(g.players[1], judge, '乐不思蜀', true);
  assert.equal(g.player.handCards.length, 1);
  assert.equal(g.skills.getData(g.player.id).dragonUsedThisTurn, true);
  assert.equal(g.events.filter(event => event.type === GameEvent.SkillVoicePlay).length, 1);
  await g.skills.onAfterJudge(g.players[1], judge, '乐不思蜀', true);
  assert.equal(g.player.handCards.length, 1, 'acceptance consumes the original once-per-turn allowance');
});

test('onAfterJudge suspends later judge hooks until 龙权 has been answered', async () => {
  const g = setup('neuvillette');
  const order: string[] = [];
  let answer!: (value: boolean) => void;
  g.driver.promptYesNo = (question: string) => {
    assert.match(question, /龙权/);
    order.push('owner asked');
    return new Promise<boolean>(resolve => { answer = resolve; });
  };
  g.skills.drivers.set(g.players[1].id, {
    promptYesNo: async () => { throw new Error('The judged character must not decide 龙权 for its owner'); },
  } as unknown as IPlayerDriver);
  g.skills.wriothesleyWarden = async () => { order.push('warden hook'); };
  g.skills.checkCitlaliShamanResult = () => { order.push('shaman hook'); };
  const top = [...g.deck.drawPile];
  const pending = g.skills.onAfterJudge(g.players[1], top[0], '乐不思蜀', true)
    .then(() => { order.push('judge returned'); });
  await setImmediate();
  assert.deepEqual(order, ['owner asked'], 'later judge hooks and the caller must remain suspended');
  assert.equal(Boolean(g.skills.getData(g.player.id).dragonUsedThisTurn), false);
  assert.deepEqual(g.deck.drawPile, top);
  answer(false);
  await pending;
  assert.deepEqual(order, ['owner asked', 'warden hook', 'shaman hook', 'judge returned']);
  assert.equal(Boolean(g.skills.getData(g.player.id).dragonUsedThisTurn), false);
  assert.deepEqual(g.deck.drawPile, top);
  assert.deepEqual(g.player.handCards, []);
  assert.deepEqual(g.events, []);
});

test('missing decision APIs never imply permission to activate optional draw skills', async () => {
  for (const heroId of ['venti', 'yae', 'neuvillette']) {
    const g = setup(heroId);
    delete (g.driver as any).promptYesNo;
    const top = [...g.deck.drawPile];
    if (heroId === 'neuvillette') await g.skills.onAfterJudge(g.players[1], top[0], '乐不思蜀', true);
    else await g.skills.onAfterDamaged(g.player, 1, null, g.players[1]);
    assert.deepEqual(g.deck.drawPile, top, heroId);
    assert.deepEqual(g.player.handCards, [], heroId);
    assert.equal(g.events.length, 0, heroId);
  }
});
