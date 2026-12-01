import test from 'node:test';
import assert from 'node:assert/strict';
import { ALL_HEROES } from '../src/data/heroes';
import { GameHost } from '../server/GameHost';
import { HumanWebUIDriver } from '../src/ui/GamePage';
import { GameSession } from '../src/core/GameSession';
import { RemotePlayerDriver } from '../server/RemotePlayerDriver';
import { EventEmitter } from 'node:events';

for (const hero of ALL_HEROES) {
  test(`${hero.name}: all currently available active skills accept cancellation without crashing`, async () => {
    const host: any = new GameHost('audit', { sockets: { sockets: new Map() }, to: () => ({ emit() {} }) } as any,
      [hero.id, 'kaeya', 'jean'].map((heroId, index) => ({ heroId, index, token: null })) as any, 3, new Map(), new Map());
    await host.initGame([]);
    try {
      host.players.forEach((p: any) => host.deck.drawCards(p, 8));
      const actor = host.players[0];
      const ctx = host.flowController.buildContext(actor.id);
      for (const driver of host.drivers.values()) {
        driver.promptYesNo = async () => false;
        driver.promptTarget = async () => null;
        driver.promptSelectCard = async () => -1;
        driver.promptSelectOption = async () => -1;
        driver.promptSelectSkill = async () => -1;
        driver.promptSelectMultipleCards = async () => [];
        driver.promptNaviaPersuadeMode = async () => 0;
        driver.promptVentiFree = async () => actor.maxHp;
      }
      for (const skill of host.skillManager.getActiveSkills(actor, ctx)) {
        await host.skillManager.executeActiveSkill(actor, skill.id, ctx);
        assert.ok(Number.isFinite(actor.hp), skill.id);
        assert.ok(actor.handCards.every(Boolean), skill.id);
      }
      await host.skillManager.onRoundStart();
      await host.skillManager.onTurnStart(actor, ctx);
      await host.skillManager.onPlayPhaseStart(actor, ctx);
      await host.skillManager.onPlayPhaseEnd(actor, ctx);
      await host.skillManager.onTurnEnd(actor, ctx);
      assert.ok(Number.isFinite(actor.hp));
      assert.ok(actor.handCards.every(Boolean));
    } finally { host.abort(); }
  });
}

test('human skill selectors support confirmation, cancellation and dispose without duplicate replies', async () => {
  const session = new GameSession();
  let callback!: (indices: number[]) => void;
  const page = { session, getInteractionTimeoutMs: () => 10000,
    closeHeroInfoPopup() {}, startPVPCountdown() {}, stopPVPCountdown() {}, clearExpiredInteraction() {},
    showSkillChoicePrompt(_title: string, _options: string[], _min: number, _max: number, finish: typeof callback) { callback = finish; return () => {}; } };
  const driver = new HumanWebUIDriver(0, page as any, session);
  const state = { id: 0, handCards: [{ id: 1, name: '杀', suit: 'Club', number: 5 }] } as any;
  const replies: unknown[] = []; driver.setPVPRespond(value => replies.push(value));
  const first = driver.promptSelectOption(state, '萨满', ['黑桃', '红桃']);
  callback([1]); callback([0]);
  assert.equal(await first, 1); assert.deepEqual(replies, [1]);
  const second = driver.promptNaviaPersuadeMode(state); callback([]); assert.equal(await second, 0);
  const multi = driver.promptSelectMultipleCards(state, '军师', () => true); callback([0]); assert.deepEqual(await multi, [0]);
  const disposed = driver.promptSelectSkill(state, [{ name: '技能', desc: '说明' }]);
  session.dispose(); await assert.rejects(disposed);
});

test('remote selectors validate choice bounds, duplicate cards and changed hands', async () => {
  class Socket extends EventEmitter {
    prompts: any[] = [];
    override emit(event: string, ...args: any[]) { if (event === 'prompt') this.prompts.push(args[0]); return super.emit(event, ...args); }
    reply(value: unknown) { this.emit('prompt_response', { requestId: this.prompts.at(-1).requestId, result: value }); }
  }
  const socket = new Socket(); const driver = new RemotePlayerDriver(0, socket as any);
  const state = { id: 0, handCards: [{ id: 1 }, { id: 2 }] } as any;
  try {
    const choice = driver.promptSelectOption(state, '花色', ['a', 'b']); socket.reply(9); assert.equal(await choice, -1);
    const duplicate = driver.promptSelectMultipleCards(state, '军师', () => true); socket.reply([0, 0]); assert.deepEqual(await duplicate, []);
    const stale = driver.promptSelectMultipleCards(state, '军师', () => true); state.handCards.reverse(); socket.reply([0]); assert.deepEqual(await stale, []);
    const valid = driver.promptSelectMultipleCards(state, '军师', () => true); socket.reply([1, 0]); assert.deepEqual(await valid, [1, 0]);
    const filtered = driver.promptSelectCard!(state, '只选择第一张', c => c.id === 2, {} as any);
    assert.deepEqual(socket.prompts.at(-1).data.validCardIds, [2]);
    socket.reply(999); assert.equal(await filtered, -1);
    const staleSingle = driver.promptSelectCard!(state, '选牌', () => true, {} as any);
    state.handCards.reverse(); socket.reply(0); assert.equal(await staleSingle, -1);
  } finally { driver.dispose(); }
});
