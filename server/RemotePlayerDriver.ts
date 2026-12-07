// ============================================================
// RemotePlayerDriver.ts — 远程玩家的IPlayerDriver（通过Socket.IO通信）
// 服务端控制响应截止时间，结束请求后通知客户端清理交互。
// ============================================================

import type { Socket } from 'socket.io';
import { randomUUID } from 'node:crypto';
import { GameSession } from '../src/core/GameSession.js';
import { HUMAN_DECISION_TIMEOUT_MS } from '../src/core/GameTiming.js';
import { CARD_SUITS, type CardSuit, type IPlayerDriver, type PlayerState, type Card, type GameContextSnapshot, type ZoneSelection } from '../src/core/types.js';
import { serializeForPvpViewer } from './PvpVisibility.js';
import { getContentCatalog, type ContentCatalog } from '../src/data/heroes.js';
import { callDatabaseRule } from '../src/core/rules/RuleRuntime.js';

export class RemotePlayerDriver implements IPlayerDriver {
  readonly playerId: number;
  private socket: Socket | null;
  private socketReady = true;
  private pendingResolves: Map<string, { resolve: (v: any) => void; defaultValue: any; type: string; data: any; deadline: number }> = new Map();
  private requestIdCounter = 0;
  private readonly requestPrefix = randomUUID();
  private disposed = false;
  private activeSkillRequest: string | null = null;
  private sharedHandCardRequest: number | null = null;
  private plannedTargets: Array<{ reason: string; targetId: number | null }> = [];
  private plannedIronChainMode: 'recast' | 'chain' | null = null;
  private unregisterSession: () => void;
  private readonly onResponse = (data: { requestId: string; result: any }) => {
    if (!this.disposed && data && typeof data.requestId === 'string') {
      if (!this.socketReady) return;
      const pending = this.pendingResolves.get(data.requestId);
      pending?.resolve(Date.now() >= pending.deadline ? pending.defaultValue : data.result);
    }
  };

  constructor(playerId: number, socket: Socket, private session = new GameSession(),
    private readonly authorizedHandPlayers: () => ReadonlySet<number> = () => new Set(),
    private readonly contentCatalog: ContentCatalog = getContentCatalog()) {
    this.playerId = playerId;
    this.socket = socket;

    socket.on('prompt_response', this.onResponse);
    this.unregisterSession = session.onDispose(() => this.dispose());
  }

  /** 更新 socket（重连时调用） */
  updateSocket(socket: Socket, replay = true): void {
    if (this.disposed) return;
    this.socket?.off('prompt_response', this.onResponse);
    this.socket = socket;
    this.socketReady = false;
    socket.on('prompt_response', this.onResponse);
    if (replay) this.resumePendingRequests();
  }

  /** Preserve pending promises and their original deadlines while transport is unavailable. */
  detachSocket(): void {
    this.socket?.off('prompt_response', this.onResponse);
    this.socket = null;
    this.socketReady = false;
  }

  /** Called only after the resumed board has installed its snapshot and event listeners. */
  resumePendingRequests(): void {
    if (this.disposed || !this.socket) return;
    this.socketReady = true;
    for (const [requestId, pending] of [...this.pendingResolves]) {
      if (Date.now() >= pending.deadline) pending.resolve(pending.defaultValue);
      else this.sendPrompt(requestId, pending);
    }
  }

  private sendPrompt(requestId: string, pending: { type: string; data: any; deadline: number }): void {
    if (!this.socketReady) return;
    this.socket?.emit('prompt', { requestId, type: pending.type, data: pending.data,
      deadline: pending.deadline, timeoutSec: Math.max(0, pending.deadline - Date.now()) / 1000 });
  }

  /** Detach a departing player; remaining players may continue against AI. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.socket?.off('prompt_response', this.onResponse);
    this.unregisterSession?.();
    for (const pending of [...this.pendingResolves.values()]) pending.resolve(pending.defaultValue);
    this.pendingResolves.clear();
    this.clearPlayDecision();
  }

  private async request(type: string, data: any, defaultValue: any): Promise<any> {
    this.session.assertActive();
    if (this.disposed) return defaultValue;
    const requestId = `${this.requestPrefix}:${++this.requestIdCounter}`;

    return this.session.wait<any>(resolve => {
      const timer = setTimeout(() => {
        this.pendingResolves.delete(requestId);
        console.log(`[RemoteDriver] Player ${this.playerId} timeout on ${type}, defaulting to`, defaultValue);
        resolve(defaultValue);
      }, HUMAN_DECISION_TIMEOUT_MS);

      const pending = { resolve, defaultValue, type, data, deadline: Date.now() + HUMAN_DECISION_TIMEOUT_MS };
      this.pendingResolves.set(requestId, pending);
      this.sendPrompt(requestId, pending);
      return () => {
        clearTimeout(timer);
        this.pendingResolves.delete(requestId);
        if (this.socketReady) this.socket?.emit('prompt_closed', { requestId });
      };
    });
  }

  // ---------- IPlayerDriver 实现 ----------

  async promptPlayCard(state: PlayerState, ctx: GameContextSnapshot): Promise<number> {
    this.clearPlayDecision();
    const originalIds = state.handCards.map(card => card.id);
    const offeredSkills = new Set(ctx.activeSkills?.map(skill => skill.id));
    const validIndex = (value: unknown) => value === -1 || value === -2
      || this.isCurrentIndex(value, state.handCards, originalIds);
    const result: unknown = await this.request('playCard', {
      state: this.sanitizeState(state), ctx: this.sanitizeContext(ctx),
    }, -1);
    if (typeof result === 'number') return validIndex(result) ? result : -1;
    if (!result || typeof result !== 'object' || Array.isArray(result)) return -1;
    const decision = result as Record<string, unknown>;
    if ('sharedCardId' in decision && ('skillId' in decision || 'cardIndex' in decision)) return -1;
    if ('skillId' in decision) {
      if (typeof decision.skillId !== 'string' || decision.skillId.length > 100
          || 'cardIndex' in decision || !offeredSkills.has(decision.skillId)
          || !ctx.activeSkills?.some(skill => skill.id === decision.skillId)) return -1;
      this.activeSkillRequest = decision.skillId;
      return -3;
    }
    const shared = 'sharedCardId' in decision;
    const cardIndex = shared ? -4 : decision.cardIndex;
    if (shared) {
      if (typeof decision.sharedCardId !== 'number' || !Number.isSafeInteger(decision.sharedCardId) || decision.sharedCardId < 0) return -1;
      this.sharedHandCardRequest = decision.sharedCardId;
    } else if (!validIndex(cardIndex)) return -1;
    if (Array.isArray(decision.targets)) {
      this.plannedTargets = decision.targets.slice(0, 16).flatMap(target => {
        if (!target || typeof target !== 'object' || typeof target.reason !== 'string'
            || target.reason.length > 160) return [];
        const targetId = target.targetId;
        return targetId === null || (typeof targetId === 'number' && Number.isInteger(targetId))
          ? [{ reason: target.reason, targetId }] : [];
      });
    }
    if (decision.ironChainMode === 'chain' || decision.ironChainMode === 'recast') {
      this.plannedIronChainMode = decision.ironChainMode;
    }
    return cardIndex as number;
  }

  takeActiveSkillRequest(): string | null {
    const skillId = this.activeSkillRequest;
    this.activeSkillRequest = null;
    return skillId;
  }

  takeSharedHandCardRequest(): number | null {
    const cardId = this.sharedHandCardRequest;
    this.sharedHandCardRequest = null;
    return cardId;
  }

  private clearPlayDecision(): void {
    this.activeSkillRequest = null;
    this.sharedHandCardRequest = null;
    this.plannedTargets = [];
    this.plannedIronChainMode = null;
  }

  /** Indices refer to the cards advertised by this prompt, never to a replacement hand. */
  private isCurrentIndex(value: unknown, cards: Card[], originalIds: number[]): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      && value < originalIds.length && cards[value]?.id === originalIds[value];
  }

  private equippedCards(state: PlayerState): Card[] {
    return Object.values(state.equipZone ?? {}).filter((card): card is Card => !!card);
  }

  private responseCards(state: PlayerState, cardName: string, ctx: GameContextSnapshot): Card[] {
    return callDatabaseRule<Card[]>('getResponseCards', [state, cardName, ctx], this.contentCatalog);
  }

  getNextBestCardIndex?(state: PlayerState, ctx: GameContextSnapshot, excludeIds: Set<number>): number {
    // Remote 客户端自行决定，服务器不做 fallback
    return -1;
  }

  async promptTarget(state: PlayerState, validTargets: number[], reason: string, ctx: GameContextSnapshot): Promise<number | null> {
    const offered = new Set(validTargets);
    const plannedIndex = this.plannedTargets.findIndex(target => target.reason === reason);
    if (plannedIndex >= 0) {
      const [{ targetId }] = this.plannedTargets.splice(plannedIndex, 1);
      if (targetId === null || (offered.has(targetId) && validTargets.includes(targetId))) return targetId;
    }
    const result: unknown = await this.request('target', {
      state: this.sanitizeState(state),
      validTargets,
      reason,
      ctx: this.sanitizeContext(ctx),
    }, null);
    return typeof result === 'number' && Number.isSafeInteger(result)
      && offered.has(result) && validTargets.includes(result) ? result : null;
  }

  async promptResponse(state: PlayerState, cardName: string, ctx: GameContextSnapshot): Promise<Card | null> {
    const offered = new Set(this.responseCards(state, cardName, ctx).map(card => card.id));
    const result: unknown = await this.request('response', {
      state: this.sanitizeState(state),
      cardName,
      ctx: this.sanitizeContext(ctx),
    }, null);
    if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
    const id = (result as { id?: unknown }).id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || !offered.has(id)) return null;
    // Never deserialize a client-supplied card. Recheck both ownership and the current
    // database conversion rules, then return the actual physical entity for consumption.
    const physical = state.handCards.find(card => card.id === id);
    return physical && this.responseCards(state, cardName, ctx).some(card => card === physical) ? physical : null;
  }

  async promptZone(state: PlayerState, targetId: number, ctx: GameContextSnapshot): Promise<ZoneSelection | null> {
    const target = ctx.players.find(player => player.id === targetId);
    if (!target) return null;
    const original = { hand: target.handCards.length, equip: this.equippedCards(target).map(card => card.id),
      judge: target.judgeZone.map(card => card.id) };
    const result: unknown = await this.request('zone', {
      state: this.sanitizeState(state),
      targetId,
      ctx: this.sanitizeContext(ctx),
    }, null);
    if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
    const { zone, index } = result as { zone?: unknown; index?: unknown };
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return null;
    if (zone === 'hand') return original.hand > 0 && target.handCards.length > 0 && index === 0 ? { zone, index } : null;
    if (zone === 'equip' && this.isCurrentIndex(index, this.equippedCards(target), original.equip)) return { zone, index };
    if (zone === 'judge' && this.isCurrentIndex(index, target.judgeZone, original.judge)) return { zone, index };
    return null;
  }

  async promptZhanBa(state: PlayerState, ctx: GameContextSnapshot): Promise<[number, number] | null> {
    const originalIds = state.handCards.map(card => card.id);
    const result: unknown = await this.request('zhanba', {
      state: this.sanitizeState(state),
      ctx: this.sanitizeContext(ctx),
    }, null);
    return Array.isArray(result) && result.length === 2 && result[0] !== result[1]
      && result.every(index => this.isCurrentIndex(index, state.handCards, originalIds))
      ? [result[0], result[1]] : null;
  }

  async promptDiscard(state: PlayerState, ctx: GameContextSnapshot): Promise<number> {
    const originalIds = state.handCards.map(card => card.id);
    const result: unknown = await this.request('discard', {
      state: this.sanitizeState(state),
      ctx: this.sanitizeContext(ctx),
    }, 0);
    return this.isCurrentIndex(result, state.handCards, originalIds) ? result : (state.handCards.length ? 0 : -1);
  }

  async promptNullification(state: PlayerState, ctx: GameContextSnapshot): Promise<boolean> {
    const offered = new Set(this.responseCards(state, '无懈可击', ctx).map(card => card.id));
    const result: unknown = await this.request('nullify', {
      state: this.sanitizeState(state),
      ctx: this.sanitizeContext(ctx),
    }, false);
    return result === true && this.responseCards(state, '无懈可击', ctx).some(card => offered.has(card.id));
  }

  async promptArmorTrigger(state: PlayerState, armorName: string, ctx: GameContextSnapshot): Promise<boolean> {
    return (await this.request('armorTrigger', {
      state: this.sanitizeState(state),
      armorName,
      ctx: this.sanitizeContext(ctx),
    }, false)) === true;
  }

  async promptWeaponEffect(state: PlayerState, weaponName: string, ctx: GameContextSnapshot): Promise<boolean> {
    return (await this.request('weaponEffect', {
      state: this.sanitizeState(state),
      weaponName,
      ctx: this.sanitizeContext(ctx),
    }, false)) === true;
  }

  async promptIronChainMode(state: PlayerState, ctx: GameContextSnapshot): Promise<'recast' | 'chain'> {
    if (this.plannedIronChainMode) {
      const mode = this.plannedIronChainMode;
      this.plannedIronChainMode = null;
      return mode;
    }
    const result: unknown = await this.request('ironChainMode', {
      state: this.sanitizeState(state),
      ctx: this.sanitizeContext(ctx),
    }, 'recast');
    return result === 'chain' ? 'chain' : 'recast';
  }

  async promptAmazingGrace(state: PlayerState, tableCards: Card[], ctx: GameContextSnapshot): Promise<number> {
    const originalIds = tableCards.map(card => card.id);
    const result: unknown = await this.request('amazingGrace', {
      tableCards,
      ctx: this.sanitizeContext(ctx),
    }, 0);
    return this.isCurrentIndex(result, tableCards, originalIds) ? result : (tableCards.length ? 0 : -1);
  }

  async promptShowCard(state: PlayerState, ctx: GameContextSnapshot): Promise<number> {
    const originalIds = state.handCards.map(card => card.id);
    const result: unknown = await this.request('showCard', {
      state: this.sanitizeState(state),
      ctx: this.sanitizeContext(ctx),
    }, 0);
    return this.isCurrentIndex(result, state.handCards, originalIds) ? result : (state.handCards.length ? 0 : -1);
  }

  async promptGenderWeapon(state: PlayerState, attackerName: string, ctx: GameContextSnapshot): Promise<'discard' | 'draw'> {
    const result: unknown = await this.request('genderWeapon', {
      state: this.sanitizeState(state),
      attackerName,
      ctx: this.sanitizeContext(ctx),
    }, 'discard');
    return result === 'draw' ? 'draw' : 'discard';
  }

  async promptYesNo(question: string): Promise<boolean> {
    return (await this.request('yesNo', { question }, false)) === true;
  }
  async promptSelectOption(state: PlayerState, title: string, options: string[]): Promise<number> {
    if (!options.length) return -1;
    const original = [...options];
    const result = await this.request('skillChoice', { state: this.sanitizeState(state), title, options }, -1);
    return Number.isInteger(result) && result >= 0 && result < original.length
      && options[result] === original[result] ? result : -1;
  }
  async promptChoice(state: PlayerState, options: string[], title: string): Promise<number> {
    return this.promptSelectOption(state, title, options);
  }
  async promptSelectSkill(state: PlayerState, skills: { name: string; desc: string }[]): Promise<number> {
    return this.promptSelectOption(state, '残魂 · 选择获得的技能', skills.map(s => `${s.name}：${s.desc}`));
  }
  async promptNaviaPersuadeMode(state: PlayerState): Promise<number> {
    const index = await this.promptSelectOption(state, '说服 · 选择方式', ['交出一张手牌：目标下回合不能出杀', '获得目标手牌：目标下回合不能成为杀的目标']);
    return index < 0 ? 0 : index + 1;
  }
  async promptSelectMultipleCards(state: PlayerState, title: string, filter: (card: Card) => boolean): Promise<number[]> {
    const allowedIndices = state.handCards.flatMap((card, index) => filter(card) ? [index] : []);
    if (!allowedIndices.length) return [];
    const originalIds = state.handCards.map(card => card.id);
    const result = await this.request('skillMultiChoice', { state: this.sanitizeState(state), title, allowedIndices }, []);
    if (!Array.isArray(result) || result.length > allowedIndices.length || new Set(result).size !== result.length) return [];
    return result.every(index => Number.isInteger(index) && allowedIndices.includes(index)
      && state.handCards[index]?.id === originalIds[index] && filter(state.handCards[index])) ? result : [];
  }

  async promptMagicGuess(state: PlayerState, ctx: GameContextSnapshot): Promise<boolean> {
    return (await this.request('magicGuess', {
      state: this.sanitizeState(state), ctx: this.sanitizeContext(ctx),
    }, false)) === true;
  }

  async promptMetaphor(): Promise<string | null> {
    const allowed = callDatabaseRule<string[]>('getMetaphorCardNames', [], this.contentCatalog);
    const result: unknown = await this.request('metaphor', {}, null);
    return typeof result === 'string' && allowed.includes(result) ? result : null;
  }

  async promptVentiFree(state: PlayerState): Promise<number> {
    const choices = callDatabaseRule<{ choices: Array<{ value: number }> }>('getVentiFreeChoices', [state], this.contentCatalog);
    const result: unknown = await this.request('ventiFree', { state: this.sanitizeState(state) }, state.maxHp);
    return typeof result === 'number' && Number.isSafeInteger(result) && choices.choices.some(choice => choice.value === result)
      ? result : state.maxHp;
  }

  async promptSuit(cardNumber: number, totalCards: number): Promise<CardSuit | null> {
    const result: unknown = await this.request('chooseSuit', { cardNumber, totalCards }, null);
    return CARD_SUITS.find(suit => suit === result) ?? null;
  }

  async promptRansackHand?(state: PlayerState, targetId: number, ctx: GameContextSnapshot): Promise<number> {
    const target = ctx.players.find(player => player.id === targetId);
    if (!target) return -1;
    const originalIds = target.handCards.map(card => card.id);
    const result: unknown = await this.request('ransackHand', {
      state: this.sanitizeState(state),
      targetId,
      ctx: this.sanitizeContext(ctx),
    }, -1);
    return this.isCurrentIndex(result, target.handCards, originalIds) ? result : -1;
  }

  async promptDiscardMulti?(state: PlayerState, count: number, ctx: GameContextSnapshot): Promise<number[]> {
    const cards = () => [...state.handCards, ...this.equippedCards(state)];
    const originalIds = cards().map(card => card.id);
    const handLength = state.handCards.length;
    const excluded = new Set(ctx.discardPrompt?.excludedCardIds ?? []);
    const result: unknown = await this.request('discardMulti', {
      state: this.sanitizeState(state),
      count,
      ctx: this.sanitizeContext(ctx),
    }, []);
    if (!Array.isArray(result) || result.length !== count || new Set(result).size !== result.length) return [];
    const current = cards();
    return result.every(index => this.isCurrentIndex(index, current, originalIds)
      && (!ctx.discardPrompt?.handOnly || index < handLength)
      && !excluded.has(current[index].id)) ? result : [];
  }

  async promptSelectCard?(state: PlayerState, title: string, filter: (card: Card) => boolean, ctx: GameContextSnapshot): Promise<number> {
    const originalIds = state.handCards.map(card => card.id);
    const allowedIndices = new Set(state.handCards.flatMap((card, index) => filter(card) ? [index] : []));
    // filter 函数无法序列化，特殊处理：客户端显示所有手牌，服务端校验
    return this.request('selectCard', {
      state: this.sanitizeState(state),
      title,
      filterHint: 'all', // 提示客户端显示所有手牌（filter无法序列化）
      validCardIds: [...allowedIndices].map(index => originalIds[index]),
      ctx: this.sanitizeContext(ctx),
    }, -1).then((result: number) => {
      // 服务端校验：确保返回的牌符合filter
      if (allowedIndices.has(result) && Number.isInteger(result) && result >= 0 && result < state.handCards.length
          && state.handCards[result].id === originalIds[result]) {
        const card = state.handCards[result];
        if (!filter(card)) {
          console.warn(`[RemotePlayerDriver] 客户端选择的牌不符合filter: ${card.name}, 返回-1`);
          return -1;
        }
        return result;
      }
      return -1;
    });
  }

  private sanitizeState(state: PlayerState): any {
    const authorized = this.authorizedHandPlayers();
    const projected = serializeForPvpViewer(state, this.playerId, authorized);
    if (state.id === this.playerId && authorized.size) projected._sharedHandPartnerId = [...authorized][0];
    return projected;
  }

  private sanitizeContext(ctx: GameContextSnapshot): any {
    const authorized = this.authorizedHandPlayers();
    const projected = serializeForPvpViewer(ctx, this.playerId, authorized);
    const viewer = projected.players?.find((player: any) => player.id === this.playerId);
    if (viewer && authorized.size) viewer._sharedHandPartnerId = [...authorized][0];
    return projected;
  }
}
