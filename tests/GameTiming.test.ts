import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { GamePage, HumanWebUIDriver } from '../src/ui/GamePage';
import { GameSession } from '../src/core/GameSession';
import { HUMAN_DECISION_TIMEOUT_MS, DEFAULT_AI_DECISION_DELAY_MS, normalizeAIDecisionDelay } from '../src/core/GameTiming';
import { DelayedAIDriver } from '../src/ai/DelayedAIDriver';
import { RemotePlayerDriver } from '../server/RemotePlayerDriver';

const state = { id: 0, role: 'Monarch', handCards: [{ id: 5, name: '无懈可击' }] } as any;

test('PVE play, response, target and skill choices expire at 15 seconds and clear their UI', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scenarios = [
    { key: 'playCard', fallback: -1, start: (d: HumanWebUIDriver) => d.promptPlayCard(state, {} as any) },
    { key: 'response', fallback: null, start: (d: HumanWebUIDriver) => d.promptResponse(state, '闪', {} as any) },
    { key: 'nullify', fallback: false, start: (d: HumanWebUIDriver) => d.promptNullification(state, {} as any) },
    { key: 'target', fallback: null, start: (d: HumanWebUIDriver) => d.promptTarget(state, [1], '技能目标', {} as any) },
    { key: 'yesNo', fallback: false, start: (d: HumanWebUIDriver) => d.promptYesNo('发动技能？') },
    { key: 'magicGuess', fallback: false, start: (d: HumanWebUIDriver) => d.promptMagicGuess() },
    { key: 'chooseSuit', fallback: null, start: (d: HumanWebUIDriver) => d.promptSuit(1, 3) },
  ];
  for (const scenario of scenarios) {
    const session = new GameSession();
    let cleared = 0;
    const countdowns: unknown[][] = [];
    const ui = {
      session,
      getInteractionTimeoutMs: (fallback: number) => fallback,
      highlightPlayableCards() {}, highlightResponseCards() {}, highlightTargets() {}, highlightNullifyCards() {},
      closeHeroInfoPopup() {}, clearHighlights() {}, hidePrompt() {}, setAvailablePlaySkills() {}, showPrompt() {},
      showYesNoPrompt() {}, showMagicGuessPrompt() {}, showSuitPrompt() {}, stopPVPCountdown() {},
      clearExpiredInteraction() { cleared++; },
      startPVPCountdown(...args: unknown[]) { countdowns.push(args); },
    };
    const driver = new HumanWebUIDriver(0, ui as unknown as GamePage, session);
    try {
      const pending = scenario.start(driver);
      assert.deepEqual(countdowns, [[15, scenario.key]]);
      t.mock.timers.tick(HUMAN_DECISION_TIMEOUT_MS - 1);
      assert.equal(driver.getResolveKey(scenario.key), true, scenario.key);
      assert.equal(cleared, 0);
      t.mock.timers.tick(1);
      assert.deepEqual(await pending, scenario.fallback, scenario.key);
      assert.equal(driver.getResolveKey(scenario.key), false, scenario.key);
      assert.equal(cleared, 1);
    } finally { session.dispose(); }
  }
});

test('PVP active play and responses advertise and enforce the same 15-second deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const socket = new EventEmitter();
  const session = new GameSession();
  const driver = new RemotePlayerDriver(0, socket as any, session);
  const prompts: any[] = [];
  const closed: string[] = [];
  socket.on('prompt', value => prompts.push(value));
  socket.on('prompt_closed', value => closed.push(value.requestId));
  try {
    for (const start of [() => driver.promptPlayCard(state, {} as any), () => driver.promptResponse(state, '闪', {} as any)]) {
      let settled = false;
      const pending = start().then(value => { settled = true; return value; });
      assert.equal(prompts.at(-1).timeoutSec, 15);
      t.mock.timers.tick(14_999);
      await Promise.resolve();
      assert.equal(settled, false);
      assert.equal(closed.length, prompts.length - 1);
      t.mock.timers.tick(1);
      await pending;
      assert.equal(closed.length, prompts.length);
    }
  } finally { session.dispose(); }
});

test('AI card, response and automatic skill decisions honor the current configured interval', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const session = new GameSession();
  let delayMs = DEFAULT_AI_DECISION_DELAY_MS;
  const driver = new DelayedAIDriver(0, () => delayMs, session);
  const decisions: string[] = [];
  (driver as any).ai = {
    promptPlayCard() { decisions.push('play'); return 0; },
    promptResponse() { decisions.push('response'); return null; },
    promptActiveSkill() { return 'clorinde_ritual'; },
    promptMagicGuess() { decisions.push('guess'); return true; },
  };
  try {
    let settled = false;
    const play = driver.promptPlayCard(state, {} as any).then(value => { settled = true; return value; });
    t.mock.timers.tick(1599);
    await Promise.resolve();
    assert.equal(settled, false);
    assert.deepEqual(decisions, []);
    t.mock.timers.tick(1);
    assert.equal(await play, 0);
    assert.deepEqual(decisions, ['play']);

    delayMs = 800;
    const response = driver.promptResponse(state, '闪', {} as any);
    t.mock.timers.tick(799);
    assert.deepEqual(decisions, ['play']);
    t.mock.timers.tick(1);
    assert.equal(await response, null);
    assert.deepEqual(decisions, ['play', 'response']);

    const skill = driver.promptActiveSkill(state, [{ id: 'clorinde_ritual', name: '仪典', description: '' }], {} as any);
    let skillSettled = false;
    void skill.then(() => { skillSettled = true; });
    t.mock.timers.tick(799);
    await Promise.resolve();
    assert.equal(skillSettled, false);
    t.mock.timers.tick(1);
    assert.equal(await skill, 'clorinde_ritual');

    const guess = driver.promptMagicGuess(state, {} as any);
    t.mock.timers.tick(799);
    assert.equal(decisions.includes('guess'), false);
    t.mock.timers.tick(1);
    assert.equal(await guess, true);
  } finally { session.dispose(); }
  assert.equal(normalizeAIDecisionDelay('2500'), 2500);
  assert.equal(normalizeAIDecisionDelay(undefined), 1600);
  assert.equal(normalizeAIDecisionDelay(-500), 1600);
});
