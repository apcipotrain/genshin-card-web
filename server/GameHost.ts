// ============================================================
// GameHost.ts — 服务端游戏主持人（创建+运行GameFlowController）
// ============================================================

import type { Server as SocketIOServer, Socket } from 'socket.io';
import { randomUUID } from 'node:crypto';
import {
  PlayerState, RoleType, GameEvent, Card, GenderType, EquipmentType,
  IPlayerDriver, GameContextSnapshot, Faction
} from '../src/core/types.js';
import { EventBus } from '../src/core/EventBus.js';
import { DeckManager } from '../src/core/DeckManager.js';
import { CardEffectManager } from '../src/core/CardEffectManager.js';
import { DamageSystem } from '../src/core/DamageSystem.js';
import { EquipEffectManager } from '../src/core/EquipEffectManager.js';
import { GameSession } from '../src/core/GameSession.js';
import { DEFAULT_AI_DECISION_DELAY_MS, normalizeAIDecisionDelay } from '../src/core/GameTiming.js';
import { GameFlowController } from '../src/core/GameFlowController.js';
import { SkillManager } from '../src/core/skills/SkillManager.js';
import { bindRuleCatalog } from '../src/core/rules/RuleRuntime.js';
import { DelayedAIDriver } from '../src/ai/DelayedAIDriver.js';
import { RemotePlayerDriver } from './RemotePlayerDriver.js';
import { serializeForPvpViewer } from './PvpVisibility.js';
import { arrangePvpSeats } from './PvpSeating.js';
import { CARD_DATA } from '../src/data/CardData.js';
import { getContentCatalog, type ContentCatalog } from '../src/data/heroes.js';
import type { Account } from './AccountManager.js';
import type { RoomSlot } from './RoomManager.js';
import type { PVELevel } from '../src/data/ContentTypes.js';

export interface PveBattle {
  matchId: string;
  chapterId: string;
  levelId: number;
  level: PVELevel;
  turnOrder: number[];
  aiDelayMs?: number;
}

/** 每个槽位对应的玩家信息 */
interface PlayerSlotInfo {
  slotIndex: number;
  socketId: string | null;
  token: string | null;   // account session token
  account: Omit<Account, 'passwordHash'> | null;
  isAI: boolean;
}

export class GameHost {
  static readonly RECONNECT_GRACE_MS = 60_000;
  readonly contentCatalog: ContentCatalog;
  readonly mode: 'pve' | 'pvp';
  private pveAIDelayMs = DEFAULT_AI_DECISION_DELAY_MS;
  private roomId: string;
  private io: SocketIOServer;
  private eventBus!: EventBus;
  private session = new GameSession();
  private deck!: DeckManager;
  private cardEffectManager!: CardEffectManager;
  private damageSystem!: DamageSystem;
  private equipManager!: EquipEffectManager;
  private skillManager!: SkillManager;
  private flowController!: GameFlowController;
  private drivers!: Map<number, IPlayerDriver>;
  private players!: PlayerState[];
  private playerSlotMap: Map<number, PlayerSlotInfo> = new Map(); // playerId → slot info
  private socketToPlayerId: Map<string, number> = new Map(); // socketId → playerId
  private heroesPicked: Map<number, string> = new Map(); // slotIndex → heroId
  private gameStarted = false;
  private monarchPlayerId: number = -1; // 从选将阶段确定的君主 playerId
  private escapedPlayerIds: Set<number> = new Set(); // 中途逃跑的真人玩家
  private reconnectTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private resumeTickets = new Map<string, string>();
  private readySockets = new Set<string>();
  private startedAt = 0;
  private resumePhase = 'Prepare';
  private resumeCurrentPlayerId = -1;

  /** 获取牌堆剩余数量（供外部读取） */
  get deckPileCount(): number {
    return this.deck?.drawPileCount ?? 160;
  }

  // 重连时保存游戏状态
  public lastGameState: { players: PlayerState[]; phase: string; round: number; turn: number } | null = null;

  constructor(
    roomId: string,
    io: SocketIOServer,
    slots: RoomSlot[],
    aiFillCount: number,
    accountMap: Map<string, Omit<Account, 'passwordHash'>>,
    tokenToSocket: Map<string, string>, // token → socketId
    monarchSlotIndex?: number,
    contentCatalog: ContentCatalog = getContentCatalog(),
    readonly pve?: PveBattle,
  ) {
    this.roomId = roomId;
    this.io = io;
    this.contentCatalog = contentCatalog;
    this.mode = pve ? 'pve' : 'pvp';
    this.pveAIDelayMs = normalizeAIDecisionDelay(pve?.aiDelayMs ?? DEFAULT_AI_DECISION_DELAY_MS);

    // 对局座位独立于房间槽位：先排主公与随机座次，再生成连续的 playerId。
    // 保留原 slot.index，供选将、账号与连接映射使用；不改动房间数组。
    this.players = [];
    this.playerSlotMap = new Map();

    const roomSlots = slots.slice(0, 8);
    const allSlots = monarchSlotIndex === undefined
      ? roomSlots : arrangePvpSeats(roomSlots, monarchSlotIndex);
    // 统计已有人数
    const realSlots = allSlots.filter(s => s.token !== null);
    let playerId = 0;

    // playerId 与对局座位数组索引一致，供回合、距离和所有客户端共同使用。
    for (const slot of allSlots) {
      const isReal = slot.token !== null;
      const account = isReal && slot.token ? accountMap.get(slot.token) || null : null;
      const socketId = isReal && slot.token ? (tokenToSocket.get(slot.token) || null) : null;
      const hero = slot.heroId ? this.contentCatalog.heroes.find(hero => hero.id === slot.heroId) : null;

      const player: PlayerState = {
        id: playerId,
        playerName: isReal
          ? (account?.nickname || account?.name || `玩家${slot.index + 1}`)
          : `AI-${playerId + 1}`,
        heroId: hero?.id || 'unknown',
        name: hero?.name || '???',
        region: hero?.region || '',
        gender: (hero?.gender === 'male' ? GenderType.Male : GenderType.Female),
        role: RoleType.None,
        maxHp: hero?.maxHp || 4,
        hp: hero?.maxHp || 4,
        handCards: [],
        equipZone: {
          [EquipmentType.None]: null,
          [EquipmentType.Weapon]: null,
          [EquipmentType.Armor]: null,
          [EquipmentType.OffensiveHorse]: null,
          [EquipmentType.DefensiveHorse]: null,
        },
        judgeZone: [],
        isFlipped: false,
        isChained: false,
        isDead: false,
        skipDrawPhase: false,
        skipPlayPhase: false,
        skipDiscardPhase: false,
        slashUsedCount: 0,
        nextSlashDamageBonus: 0,
        wineUsedThisTurn: false,
      };
      if (pve) {
        player.faction = playerId < pve.level.allyCount ? Faction.Ally : Faction.Enemy;
        if (!isReal) player.playerName = playerId < pve.level.allyCount ? `副将${playerId}` : player.name;
      }

      this.players.push(player);
      this.playerSlotMap.set(playerId, {
        slotIndex: slot.index,
        socketId,
        token: slot.token ?? null,
        account,
        isAI: !isReal,
      });
      if (socketId) {
        this.socketToPlayerId.set(socketId, playerId);
        this.readySockets.add(socketId);
      }

      playerId++;
    }

    console.log(`[GameHost] 房间 ${roomId}: ${realSlots.length} 真人 + ${(allSlots.length - realSlots.length)} AI = ${this.players.length} 玩家 (主公首位，其余随机座次)`);
  }

  /** 初始化游戏核心组件 */
  async initGame(heroesForAI: string[]): Promise<void> {
    // 为AI分配英雄（跳过已有heroId的AI，如AI主公已在选将阶段确定英雄）
    let aiHeroIndex = 0;
    for (const [pid, slotInfo] of this.playerSlotMap) {
      if (!slotInfo.isAI) continue;
      const p = this.players.find(pp => pp.id === pid);
      if (!p) continue;
      // 如果该AI已有heroId（如AI主公在选将阶段已确定），跳过
      if (p.heroId && p.heroId !== 'unknown') continue;
      if (heroesForAI && aiHeroIndex < heroesForAI.length) {
        const heroId = heroesForAI[aiHeroIndex++];
        const hero = this.contentCatalog.heroes.find(hero => hero.id === heroId);
        if (hero) {
          p.heroId = hero.id;
          p.name = hero.name;
          p.region = hero.region;
          p.gender = hero.gender === 'male' ? GenderType.Male : GenderType.Female;
          p.maxHp = hero.maxHp;
          p.hp = hero.maxHp;
          // AI 玩家统一用 AI-数字 命名，与构造函数一致
          // p.playerName 已在构造函数中设为 `AI-${playerId + 1}`，无需覆盖
        }
      }
    }

    // ==================== 创建核心组件 ====================
    bindRuleCatalog(this.players, this.contentCatalog);
    this.eventBus = new EventBus();
    this.deck = new DeckManager(this.eventBus);
    this.deck.init(CARD_DATA);

    // 联机 AI 统一使用 1.6 秒决策间隔，与客户端设置面板保持一致。
    this.drivers = new Map();
    for (const [pid, slotInfo] of this.playerSlotMap) {
      if (slotInfo.isAI) {
        this.drivers.set(pid, new DelayedAIDriver(pid, () => this.mode === 'pve' ? this.pveAIDelayMs : DEFAULT_AI_DECISION_DELAY_MS, this.session, this.contentCatalog));
      } else if (slotInfo.socketId) {
        const socket = this.io.sockets.sockets.get(slotInfo.socketId);
        if (socket) {
          this.drivers.set(pid, new RemotePlayerDriver(pid, socket, this.session, () => this.getAuthorizedHandPlayerIds(pid), this.contentCatalog));
        } else {
          // 断线了，用AI暂代
          this.drivers.set(pid, new DelayedAIDriver(pid, () => DEFAULT_AI_DECISION_DELAY_MS, this.session, this.contentCatalog));
        }
      } else {
        this.drivers.set(pid, new DelayedAIDriver(pid, () => DEFAULT_AI_DECISION_DELAY_MS, this.session, this.contentCatalog));
      }
    }

    this.damageSystem = new DamageSystem(this.deck, this.eventBus, this.drivers, this.players);
    this.equipManager = new EquipEffectManager(this.deck, this.eventBus, this.damageSystem, this.drivers, this.players);
    this.cardEffectManager = new CardEffectManager(
      this.deck, this.eventBus, this.damageSystem, this.equipManager,
      this.drivers, this.players
    );

    // SkillManager
    this.skillManager = new SkillManager(this.deck, this.eventBus, this.damageSystem, this.drivers, this.players, this.contentCatalog);
    this.skillManager.cardEffectManager = this.cardEffectManager as any;
    (this.cardEffectManager.skillManager as any) = this.skillManager as any;
    (this.damageSystem.skillManager as any) = this.skillManager as any;

    // 铁索传导回调
    this.damageSystem.onTransmitChain = (target, damage, sourceCard, source) =>
      this.cardEffectManager.transmitChainedDamage(target, damage, sourceCard, source, false);

    // GameFlowController
    this.flowController = new GameFlowController(
      this.players, this.deck, this.eventBus, this.cardEffectManager,
      this.damageSystem, this.equipManager, this.drivers, this.session
    );
    (this.flowController.skillManager as any) = this.skillManager as any;

    // PVP 模式延迟：DelayedAIDriver 已为每次 AI 决策提供统一的 1600ms 延迟，
    // 此处仅保留回合间延迟，aiActionDelayMs 归零避免双重叠加
    this.flowController.turnDelayMs = this.mode === 'pve' ? 500 : 2500;
    this.flowController.aiActionDelayMs = 0;      // DelayedAIDriver 已覆盖每次决策延迟

    // ==================== 转发事件到各客户端 ====================
    this.registerEventForwarding();
  }

  /** 将 EventBus 事件即时广播到各客户端（带身份脱敏）。
   *  不再批量缓冲：服务端 aiActionDelayMs/turnDelayMs 已自然节流，
   *  逐条推送让客户端可以逐条渲染，避免批量爆破。
   *  Prompt 类事件由 RemotePlayerDriver 单独通过 prompt 通道发送，此处跳过。 */
  private registerEventForwarding(): void {
    const allGameEvents = Object.values(GameEvent);
    // 不转发给客户端的事件（由 RemotePlayerDriver.prompt 独立处理）
    const skipEvents = new Set([
      GameEvent.PromptPlayCard, GameEvent.PromptResponse,
      GameEvent.PromptTarget, GameEvent.PromptDiscard,
      GameEvent.PromptNullification,
    ]);

    for (const eventType of allGameEvents) {
      if (skipEvents.has(eventType as GameEvent)) continue;
      this.eventBus.on(eventType, (eventData) => {
        try {
          if (eventType === GameEvent.TurnStarted) {
            this.resumeCurrentPlayerId = Number(eventData.data.playerId);
            this.resumePhase = 'Prepare';
          } else if (eventType === GameEvent.PhaseChanged) {
            this.resumePhase = String(eventData.data.phase);
          }
          // 将当前玩家状态 + 牌堆数量注入到事件 data 中，让客户端能实时更新战场
          const enrichedData = {
            ...eventData,
            data: {
              ...(eventData.data || {}),
              players: this.players,
              drawPileCount: this.deck?.drawPileCount ?? 0,
            },
          };

          // 私有技能日志只转发给该事件指定的玩家。
          const visibleTo = eventData.data?.visibleTo;
          // 对每个真人玩家：脱敏后即时发送
          for (const [pid, slotInfo] of this.playerSlotMap) {
            if (slotInfo.isAI || !slotInfo.socketId || !this.readySockets.has(slotInfo.socketId)) continue;
            if (Array.isArray(visibleTo) && !visibleTo.includes(pid)) continue;
            const sanitized = this.sanitizeEventForPlayer(enrichedData, pid);
            this.io.to(slotInfo.socketId).emit('game_event', sanitized);
          }
        } catch (err) {
          console.error(`[GameHost] 事件转发异常 (${eventType}):`, err);
        }
      });
    }
  }

  /** 为特定玩家脱敏事件数据 */
  private sanitizeEventForPlayer(eventData: any, viewerPlayerId: number): any {
    const authorizedHands = this.getAuthorizedHandPlayerIds(viewerPlayerId);
    const cloned = serializeForPvpViewer(eventData, viewerPlayerId, authorizedHands);

    // 注入技能标记数据到玩家对象（全部状态标记，确保PVP客户端可用）
    const injectSkillMarks = (p: any) => {
      if (p.id === viewerPlayerId && authorizedHands.size) p._sharedHandPartnerId = [...authorizedHands][0];
      p.attachedCardCount = this.skillManager?.getAttachedCardCount(p) ?? 0;
      const data = this.skillManager?.getData(p.id);
      if (data) {
        if (data.jadeCount > 0) p._jadeCount = data.jadeCount;
        if (data.musouCount > 0) p._musouCount = data.musouCount;
        if (data.emptyMoonCount > 0) p._emptyMoonCount = data.emptyMoonCount;
        if (data.frostMoonCount > 0) p._frostMoonCount = data.frostMoonCount;
        if (data.hasFireworkMark) p._hasFireworkMark = true;
        if (data.sealedSuits && Object.values(data.sealedSuits).some(Boolean)) p._sealedSuits = { ...data.sealedSuits };
        if (data.contractPartnerId !== undefined) p._contractPartnerId = data.contractPartnerId;
        if (data.leaderActive) { p._leaderActive = true; p._leaderDamageTaken = data.leaderDamageTaken || 0; }
        if (data.butterflyActive) p._butterflyActive = true;
        if (data.nilouStance) p._nilouStance = data.nilouStance;
        if (data.mapleLeaves && data.mapleLeaves.length > 0) p._mapleLeaves = data.mapleLeaves.length;
        if (data.knowledgeCards && data.knowledgeCards.length > 0) p._knowledgeCards = data.knowledgeCards.length;
        if (data.mercenaryActive) { p._mercenaryActive = true; p._mercenaryTargetId = data.mercenaryTargetId; }
        if (data.iceFeatherCount > 0) p._iceFeatherCount = data.iceFeatherCount;
      }
      return p;
    };

    if (cloned.data?.players) {
      cloned.data.players = cloned.data.players.map(injectSkillMarks);
    }
    if (cloned.players) {
      cloned.players = cloned.players.map(injectSkillMarks);
    }
    // 处理嵌套在 event data 中的 players
    if (cloned.data && typeof cloned.data === 'object') {
      for (const key of Object.keys(cloned.data)) {
        if (cloned.data[key] && typeof cloned.data[key] === 'object' && cloned.data[key].players) {
          cloned.data[key].players = cloned.data[key].players.map(injectSkillMarks);
        }
      }
    }

    return cloned;
  }

  /** 根据 socketId 获取对应的 playerId */
  getPlayerIdForSocketId(socketId: string): number | undefined {
    return this.socketToPlayerId.get(socketId);
  }

  /** 获取 playerId → socketId 的映射 */
  getPlayerIds(): number[] {
    return [...this.playerSlotMap.keys()];
  }

  /** 为特定视角玩家生成脱敏后的玩家列表 */
  getSanitizedPlayers(viewerPlayerId: number): any[] {
    return this.sanitizeEventForPlayer({ players: this.players }, viewerPlayerId).players;
  }

  /** Only a live, reciprocal contract recorded by the server authorizes another hand. */
  private getAuthorizedHandPlayerIds(viewerPlayerId: number): ReadonlySet<number> {
    const allowed = new Set<number>();
    if (!this.skillManager || (this.skillManager as any)._clorindeTroupeActive) return allowed;
    const viewer = this.players.find(player => player.id === viewerPlayerId && !player.isDead);
    if (!viewer) return allowed;
    const partnerId = this.skillManager.getData(viewerPlayerId).contractPartnerId;
    const partner = this.players.find(player => player.id === partnerId && !player.isDead);
    if (partner && partner.id !== viewerPlayerId && this.skillManager.getData(partner.id).contractPartnerId === viewerPlayerId) allowed.add(partner.id);
    return allowed;
  }

  /** Explicit departure forfeits control. A transient disconnect retains decisions for 60 seconds. */
  handleDisconnect(socketId: string, abandon = false): void {
    const playerId = this.socketToPlayerId.get(socketId);
    if (playerId === undefined) return;

    const slotInfo = this.playerSlotMap.get(playerId);
    if (!slotInfo || slotInfo.isAI) return;

    slotInfo.socketId = null;
    this.socketToPlayerId.delete(socketId);
    this.readySockets.delete(socketId);
    this.resumeTickets.delete(socketId);
    const oldDriver = this.drivers?.get(playerId);
    if (oldDriver instanceof RemotePlayerDriver) oldDriver.detachSocket();
    const existingTimer = this.reconnectTimers.get(playerId);
    if (existingTimer) clearTimeout(existingTimer);
    const forfeit = () => {
      this.reconnectTimers.delete(playerId);
      slotInfo.token = null;
      // 游戏进行中：标记逃跑，用AI接替
      this.escapedPlayerIds.add(playerId);
      if (oldDriver instanceof RemotePlayerDriver) oldDriver.dispose();
      if (this.drivers) {
        this.drivers.set(playerId, new DelayedAIDriver(playerId, () => DEFAULT_AI_DECISION_DELAY_MS, this.session, this.contentCatalog));
      }
    };
    if (abandon) forfeit();
    else this.reconnectTimers.set(playerId, this.session.setTimeout(forfeit, GameHost.RECONNECT_GRACE_MS));
  }

  /** 检查是否还有人类玩家在线 */
  hasAnyHumanPlayer(): boolean {
    for (const [, info] of this.playerSlotMap) {
      if (!info.isAI && info.socketId) return true;
    }
    return false;
  }

  hasReconnectableHumanPlayer(): boolean {
    return [...this.playerSlotMap.values()].some(info => !info.isAI && info.token !== null);
  }

  /** Bind only an authenticated session token, never a client-supplied player ID. */
  handleReconnect(token: string, socket: Socket, allowPveSettlement = false): any | null {
    if (!this.session.active || (this.winner && !(allowPveSettlement && this.mode === 'pve'))) return null;
    const entry = [...this.playerSlotMap].find(([, info]) => !info.isAI && info.token === token);
    if (!entry) return null;
    const [playerId, info] = entry;
    if (info.socketId) {
      this.socketToPlayerId.delete(info.socketId);
      this.readySockets.delete(info.socketId);
      this.resumeTickets.delete(info.socketId);
    }
    const timer = this.reconnectTimers.get(playerId);
    if (timer) clearTimeout(timer);
    this.reconnectTimers.delete(playerId);
    info.socketId = socket.id;
    this.socketToPlayerId.set(socket.id, playerId);
    const driver = this.drivers.get(playerId);
    if (!(driver instanceof RemotePlayerDriver)) return null;
    driver.updateSocket(socket, false);
    const resumeId = randomUUID();
    this.resumeTickets.set(socket.id, resumeId);
    return this.getResumeState(playerId, resumeId);
  }

  private getResumeState(playerId: number, resumeId: string): any {
    return { roomId: this.roomId, resumeId, mode: this.mode, ...(this.pve ? { pve: this.pve } : {}), contentVersion: this.contentCatalog.version, contentCatalog: this.contentCatalog,
      players: this.getSanitizedPlayers(playerId), yourPlayerId: playerId, monarchRegion: this.getMonarchRegion(),
      drawPileCount: this.deckPileCount, phase: this.resumePhase, currentPlayerId: this.resumeCurrentPlayerId,
      round: this.flowController?.roundCount ?? 0, turn: this.flowController?.currentTurnInRound ?? 0,
      elapsedMs: this.startedAt ? Math.max(0, Date.now() - this.startedAt) : 0 };
  }

  /** Refresh the snapshot once more before replay, since the game may advance during page setup. */
  resumeReady(socketId: string, resumeId: string): boolean {
    if (!resumeId || this.resumeTickets.get(socketId) !== resumeId || !this.session.active) return false;
    const playerId = this.socketToPlayerId.get(socketId);
    if (playerId === undefined) return false;
    this.resumeTickets.delete(socketId);
    this.readySockets.add(socketId);
    const state = this.getResumeState(playerId, resumeId);
    const { contentCatalog, ...snapshot } = state;
    this.io.to(socketId).emit('game_resume_state', snapshot);
    const driver = this.drivers.get(playerId);
    if (driver instanceof RemotePlayerDriver) driver.resumePendingRequests();
    return true;
  }

  /** 设置君主（选将阶段确定后调用）。
   *  @param monarchSlotIndex room 槽位索引（0-7），不是 playerId。
   *  通过 playerSlotMap 查找该槽位对应的 playerId。 */
  setMonarchPlayerId(monarchSlotIndex: number): void {
    // 通过 slotIndex → playerId 映射找到正确的 player
    const pid = this.getPlayerIdBySlotIndex(monarchSlotIndex);
    if (pid === undefined) {
      console.error(`[GameHost] setMonarchPlayerId: 槽位 ${monarchSlotIndex} 无对应玩家`);
      return;
    }
    this.monarchPlayerId = pid;
    // 预设置该玩家的角色为主公
    if (this.players && pid >= 0 && pid < this.players.length) {
      this.players[pid].role = RoleType.Monarch;
    }
  }

  /** 根据槽位索引查找 playerId */
  getPlayerIdBySlotIndex(slotIndex: number): number | undefined {
    for (const [pid, info] of this.playerSlotMap) {
      if (info.slotIndex === slotIndex) return pid;
    }
    return undefined;
  }

  /** PVP 客户端只依赖服务端确认的主公地区选择 BGM，避免从本地座位或隐藏身份推断。 */
  getMonarchRegion(): string {
    if (this.pve) return this.contentCatalog.chapters.find(chapter => chapter.id === this.pve!.chapterId)?.region ?? '';
    if (this.monarchPlayerId < 0) return '';
    return this.players.find(player => player.id === this.monarchPlayerId)?.region || '';
  }

  /** 开始游戏 */
  async start(): Promise<void> {
    this.gameStarted = true;
    this.startedAt = Date.now();
    console.log(`[GameHost] 房间 ${this.roomId} 游戏开始！`);

    // 确保君主角色已预分配（setMonarchPlayerId 已设置role，其余角色由assignRoles随机分配）
    const monarchHumanId = this.monarchPlayerId >= 0 && !this.playerSlotMap.get(this.monarchPlayerId)?.isAI
      ? this.monarchPlayerId : undefined;

    await this.flowController.startGame(this.pve ? 0 : monarchHumanId, this.pve?.turnOrder);
  }

  /** PVE personal pacing is server-owned; PVP keeps the common room interval. */
  setPveAIDelay(value: unknown): void {
    if (this.pve) this.pveAIDelayMs = normalizeAIDecisionDelay(value);
  }

  /** 终止游戏（所有玩家离开时调用） */
  abort(): void {
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    this.resumeTickets.clear();
    this.readySockets.clear();
    this.session.dispose();
    this.eventBus?.clear();
    for (const driver of this.drivers?.values() ?? []) {
      if (driver instanceof RemotePlayerDriver) driver.dispose();
    }
    if (this.flowController) {
      this.flowController.abort();
    }
  }

  /** 获取游戏胜利方（游戏结束后可用） */
  get winner(): string | null {
    return this.flowController?.gameOverWinner ?? null;
  }

  /** 获取游戏结果数据（含击杀统计 + 逃跑标记），供服务端计算经验 */
  getGameResultData(): { winner: string | null; players: Array<{ playerId: number; name: string; role: string; accountId: string | null; token: string | null; isAI: boolean; escaped: boolean }>; killStats: Record<number, { monarch: number; minister: number; rebel: number; traitor: number }>; escapedPlayerIds: number[] } | null {
    if (!this.flowController) return null;
    const killStats: Record<number, { monarch: number; minister: number; rebel: number; traitor: number }> = {};
    for (const [pid, stats] of this.flowController.killStats) {
      killStats[pid] = { ...stats };
    }
    const escapedArr = [...this.escapedPlayerIds];
    const players = this.players.map(p => {
      const slotInfo = this.playerSlotMap.get(p.id);
      return {
        playerId: p.id,
        name: p.playerName,
        role: p.role,
        accountId: slotInfo?.account?.id ?? null,
        token: slotInfo?.token ?? null,
        isAI: slotInfo?.isAI ?? false,
        escaped: escapedArr.includes(p.id),
      };
    });
    return { winner: this.winner, players, killStats, escapedPlayerIds: escapedArr };
  }

  /** 计算所有真人玩家的经验值列表（逃跑者 totalExp=0） */
  computeExpForAllPlayers(): Array<{ playerId: number; baseExp: number; bonusExp: number; totalExp: number; oldLevel: number; newLevel: number; leveledUp: boolean; escaped: boolean }> | null {
    const result = this.getGameResultData();
    if (!result) return null;
    const winner = result.winner;
    const escapedSet = new Set(result.escapedPlayerIds);
    const list: Array<{ playerId: number; baseExp: number; bonusExp: number; totalExp: number; oldLevel: number; newLevel: number; leveledUp: boolean; escaped: boolean }> = [];
    for (const p of result.players) {
      const escaped = escapedSet.has(p.playerId);
      // 逃跑者经验直接为零
      const baseExp = escaped ? 0 : GameHost.calcBaseExp(p.role, winner);
      const stats = result.killStats[p.playerId] ?? { monarch: 0, minister: 0, rebel: 0, traitor: 0 };
      const bonusExp = escaped ? 0 : GameHost.calcKillExp(p.role, stats);
      const totalExp = baseExp + bonusExp;
      list.push({
        playerId: p.playerId,
        baseExp,
        bonusExp,
        totalExp,
        oldLevel: 0,
        newLevel: 0,
        leveledUp: false,
        escaped,
      });
    }
    return list;
  }

  /** 根据 role 计算胜利基础经验 */
  static calcBaseExp(role: string, winner: string | null): number {
    if (!winner) return 20;
    if (winner.includes('内奸')) {
      if (role === RoleType.Traitor) return 100;
      return 20;
    }
    if (winner.includes('反贼')) {
      if (role === RoleType.Rebel) return 40;
      return 20;
    }
    // 主忠阵营胜利
    if (role === RoleType.Monarch) return 75;
    if (role === RoleType.Minister) return 50;
    return 20; // 内奸在主忠阵营胜利中失败
  }

  /** 根据击杀统计计算额外经验 */
  static calcKillExp(role: string, stats: { monarch: number; minister: number; rebel: number; traitor: number }): number {
    let bonus = 0;
    if (role === RoleType.Monarch) {
      if (stats.rebel) bonus += 3;
      if (stats.traitor) bonus += 2;
      if (stats.minister) bonus -= 5;
    } else if (role === RoleType.Minister) {
      if (stats.rebel) bonus += 3;
      if (stats.traitor) bonus += 2;
      if (stats.monarch) bonus -= 5;
    } else if (role === RoleType.Rebel) {
      if (stats.minister) bonus += 3;
      if (stats.traitor) bonus += 3;
      if (stats.monarch) bonus += 5;
    } else if (role === RoleType.Traitor) {
      bonus += (stats.monarch + stats.minister + stats.rebel + stats.traitor) * 3;
    }
    return bonus;
  }

  /** 获取游戏进行中的状态快照（用于重连） */
  getStateSnapshot(): { players: PlayerState[]; phase: string; round: number; turn: number } | null {
    if (!this.flowController) return null;
    return {
      players: this.players,
      phase: 'playing',
      round: this.flowController.roundCount,
      turn: this.flowController.currentTurnInRound,
    };
  }
}
