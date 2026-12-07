import { randomInt, randomUUID } from 'node:crypto';
import type { Server, Socket } from 'socket.io';
import { Faction } from '../src/core/types.js';
import { normalizeAIDecisionDelay } from '../src/core/GameTiming.js';
import type { ContentCatalog, PVELevel } from '../src/data/ContentTypes.js';
import type { PublicAccount } from './AccountApiClient.js';
import { GameHost, type PveBattle } from './GameHost.js';
import type { RoomSlot } from './RoomManager.js';
import type { PveSettlementQueue } from './PveSettlementQueue.js';

interface Match {
  account: PublicAccount; token: string; socket: Socket | null; catalog: ContentCatalog;
  pve: PveBattle; picked: string[]; candidates: string[]; expiresAt: number;
  host?: GameHost; starting?: boolean; finishing?: boolean; expiry?: ReturnType<typeof setTimeout>;
}

/** The browser submits decisions only. Candidate sets, live state and rewards belong to this service. */
export class PveMatchService {
  private matches = new Map<string, Match>(); // stable account ID, independent of socket reconnects
  private preparing = new Map<string, { token: string; socketId: string }>();
  static readonly DRAFT_TTL_MS = 5 * 60_000;
  constructor(private io: Server, private latest: () => Promise<ContentCatalog>, private settlements: PveSettlementQueue,
    private hostFactory: (...args: ConstructorParameters<typeof GameHost>) => GameHost = (...args) => new GameHost(...args),
    private now: () => number = Date.now) {}

  hasAccount(accountId: string): boolean {
    const match = this.matches.get(accountId);
    if (match && !match.host && !match.starting && match.expiresAt <= this.now()) this.remove(match);
    return this.matches.has(accountId) || this.preparing.has(accountId);
  }

  async prepare(account: PublicAccount, token: string, socket: Socket, levelId: unknown, aiDelayMs?: unknown): Promise<void> {
    if (!Number.isSafeInteger(levelId)) throw Error('关卡编号无效');
    if (this.hasAccount(account.id)) {
      const current = this.matches.get(account.id);
      if (current && !current.host && !current.starting && current.token === token && current.pve.levelId === levelId) {
        current.socket = socket; this.sendSelection(current); return;
      }
      throw Error('已有进行中的PVE选将或对局，请先退出或恢复原对局');
    }
    const preparation = { token, socketId: socket.id };
    this.preparing.set(account.id, preparation);
    let catalog: ContentCatalog;
    try { catalog = await this.latest(); } catch (error) {
      if (this.preparing.get(account.id) === preparation) this.preparing.delete(account.id);
      throw error;
    }
    if (this.preparing.get(account.id) !== preparation) return;
    this.preparing.delete(account.id);
    if (!socket.connected) return;
    if (this.hasAccount(account.id)) throw Error('该账号已有进行中的PVE对局');
    const chapterIndex = catalog.chapters.findIndex(ch => ch.levels.some(level => level.id === levelId));
    const chapter = catalog.chapters[chapterIndex], level = chapter?.levels.find(level => level.id === levelId);
    if (!chapter || !level || chapter.placeholder) throw Error('关卡尚未开放');
    const previous = catalog.chapters[chapterIndex - 1];
    const previousStars = previous?.levels.reduce((sum, item) => sum + (account.pveStars?.[item.id] ?? 0), 0) ?? 0;
    if (account.level < chapter.requiredLevel || (previous && previousStars < chapter.requiredStars)) throw Error('尚未达到章节解锁条件');
    if (level.allyCount < 1 || level.enemyCount < 1 || level.allyCount + level.enemyCount > 8 ||
      level.enemyHeroes.length !== level.enemyCount || level.enemyHeroes.some(id => !catalog.heroes.some(h => h.id === id))) throw Error('关卡队伍配置无效');
    if (catalog.heroes.filter(hero => !level.bannedHeroes.includes(hero.id)).length < level.allyCount) throw Error('本关可用角色不足');
    const match: Match = { account, token, socket, catalog, picked: [], candidates: [], expiresAt: this.now() + PveMatchService.DRAFT_TTL_MS,
      pve: { matchId: randomUUID(), chapterId: chapter.id, levelId: level.id, level, turnOrder: [], aiDelayMs: normalizeAIDecisionDelay(aiDelayMs) } };
    this.matches.set(account.id, match);
    match.expiry = setTimeout(() => { if (!match.host && !match.starting) this.remove(match); }, PveMatchService.DRAFT_TTL_MS);
    match.expiry.unref();
    try { this.nextCandidates(match); } catch (error) { this.remove(match); throw error; }
  }

  private sendSelection(match: Match, resuming = false): void {
    match.socket?.emit('pve_hero_select', { ...match.pve, resuming, contentVersion: match.catalog.version, contentCatalog: match.catalog,
      pickIndex: match.picked.length, allyCount: match.pve.level.allyCount, candidates: match.candidates, picked: [...match.picked] });
  }

  private nextCandidates(match: Match): void {
    const banned = new Set([...match.pve.level.bannedHeroes, ...match.picked]);
    const pool = match.catalog.heroes.filter(h => !banned.has(h.id)).map(h => h.id);
    // Unbiased sampling without replacement; the sent set is saved until this step is accepted.
    for (let i = pool.length - 1; i > 0; i--) { const j = randomInt(i + 1); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    match.candidates = pool.slice(0, 3);
    if (!match.candidates.length) throw Error('本关可用角色不足');
    this.sendSelection(match);
  }

  async pick(accountId: string, socket: Socket, data: { matchId?: string; heroId?: string; pickIndex?: number }): Promise<void> {
    const match = this.matches.get(accountId);
    if (!match || match.socket?.id !== socket.id || match.pve.matchId !== data?.matchId || match.host || match.starting) throw Error('选将已失效，请重新进入关卡');
    if (match.expiresAt <= this.now()) { this.remove(match); throw Error('选将已超时，请重新进入关卡'); }
    if (data.pickIndex !== match.picked.length || !match.candidates.includes(data.heroId ?? '')) throw Error('请选择当前候选中的角色');
    match.picked.push(data.heroId!);
    if (match.picked.length < match.pve.level.allyCount) { this.nextCandidates(match); return; }
    match.starting = true;
    if (match.expiry) clearTimeout(match.expiry);
    const heroIds = [...match.picked, ...match.pve.level.enemyHeroes];
    try { match.pve.turnOrder = resolvePveTurnOrder(match.pve.level, heroIds); }
    catch (error) { this.remove(match); throw error; }
    const slots: RoomSlot[] = heroIds.map((heroId, index) => ({ index, heroId, ready: true, isHost: index === 0, connected: index === 0,
      token: index === 0 ? match.token : null, accountId: index === 0 ? match.account.id : null,
      accountName: index === 0 ? match.account.name : null, nickname: index === 0 ? match.account.nickname : null, avatar: index === 0 ? match.account.avatar : null }));
    let host: GameHost;
    try { host = this.hostFactory(match.pve.matchId, this.io, slots, slots.length - 1,
      new Map([[match.token, match.account]]), new Map([[match.token, socket.id]]), undefined, match.catalog, match.pve); }
    catch (error) { this.remove(match); throw error; }
    match.host = host;
    try {
      await host.initGame([]);
      if (this.matches.get(accountId) !== match) { host.abort(); return; }
      match.starting = false;
      socket.emit('game_start', { roomId: match.pve.matchId, mode: 'pve', pve: match.pve,
        contentVersion: match.catalog.version, contentCatalog: match.catalog, yourPlayerId: 0,
        players: host.getSanitizedPlayers(0), drawPileCount: host.deckPileCount, monarchRegion: host.getMonarchRegion() });
      void host.start().then(() => this.finish(match)).catch(error => {
        console.error('[PVE] 对局执行失败:', error instanceof Error ? error.message : 'unknown');
        if (this.matches.get(accountId) === match) match.socket?.emit('game_over', { roomId: match.pve.matchId, mode: 'pve', winner: 'aborted', error: 'PVE对局异常终止，本局未结算' });
      }).finally(() => { this.remove(match); host.abort(); });
    } catch (error) { this.remove(match); host.abort(); throw error; }
  }

  private async finish(match: Match): Promise<void> {
    const host = match.host!;
    if (this.matches.get(match.account.id) !== match || !host.winner || host.winner === 'aborted') return;
    match.finishing = true;
    const result = host.getGameResultData();
    if (result?.escapedPlayerIds.includes(0)) return;
    const stars = computePveStars(host.winner, host.getStateSnapshot()?.players ?? []);
    const entry = { accountId: match.account.id, operationId: match.pve.matchId, levelId: match.pve.levelId,
      contentVersion: match.catalog.version, stars, amount: 20 };
    this.settlements.enqueue(entry); // journal before contacting Java; retries use the identical operation ID
    const settled = await this.settlements.attempt(entry);
    if (this.matches.get(match.account.id) !== match) return;
    match.socket?.emit('game_over', { roomId: match.pve.matchId, mode: 'pve', winner: host.winner, stars,
      pveStars: settled?.pveStars, settlementPending: !settled, killStats: result?.killStats ?? {}, escapedPlayerIds: [],
      expByPlayerId: settled ? { 0: { baseExp: 20, bonusExp: 0, totalExp: settled.totalExp, oldLevel: settled.oldLevel,
        newLevel: settled.newLevel, leveledUp: settled.leveledUp, escaped: false } } : {} });
  }

  reconnect(accountId: string, token: string, socket: Socket): boolean {
    if (!this.hasAccount(accountId)) return false;
    const match = this.matches.get(accountId);
    if (!match) throw Error('PVE正在准备中，请稍后重试');
    if (match.token !== token) throw Error('账号已有PVE对局，请使用原登录会话恢复，或等待恢复窗口结束');
    if (match.expiry && match.host) clearTimeout(match.expiry);
    match.socket = socket;
    if (match.host) {
      const snapshot = match.host.handleReconnect(token, socket, true);
      if (!snapshot) { this.remove(match); return false; }
      socket.emit('game_resume', snapshot);
    } else this.sendSelection(match, true);
    return true;
  }

  resumeReady(token: string, socket: Socket, data: { roomId?: string; resumeId?: string }): boolean {
    const match = [...this.matches.values()].find(item => item.token === token && item.socket?.id === socket.id);
    return !!(match?.host && match.pve.matchId === data?.roomId && typeof data.resumeId === 'string' && match.host.resumeReady(socket.id, data.resumeId));
  }

  disconnect(socketId: string): void {
    for (const [accountId, pending] of this.preparing) if (pending.socketId === socketId) this.preparing.delete(accountId);
    const match = [...this.matches.values()].find(item => item.socket?.id === socketId);
    if (!match) return;
    match.socket = null;
    if (!match.host) return; // drafts retain the original, bounded five-minute expiry
    match.host.handleDisconnect(socketId);
    if (match.expiry) clearTimeout(match.expiry);
    match.expiry = setTimeout(() => { this.remove(match); match.host?.abort(); }, GameHost.RECONNECT_GRACE_MS);
    match.expiry.unref();
  }

  leave(accountId: string, socketId?: string, matchId?: string): void {
    const match = this.matches.get(accountId);
    if (!match || (socketId && match.socket?.id !== socketId) || (matchId && match.pve.matchId !== matchId)) return;
    this.remove(match); match.host?.abort();
  }

  leaveSession(token: string, socketId: string, matchId?: string): void {
    if (!matchId) for (const [accountId, pending] of this.preparing) {
      if (pending.token === token && pending.socketId === socketId) this.preparing.delete(accountId);
    }
    const match = [...this.matches.values()].find(item => item.token === token && item.socket?.id === socketId);
    if (match) this.leave(match.account.id, socketId, matchId);
  }

  setAIDelay(accountId: string, socketId: string, delay: unknown): void {
    const match = this.matches.get(accountId);
    if (!match || match.socket?.id !== socketId) return;
    match.pve.aiDelayMs = normalizeAIDecisionDelay(delay); match.host?.setPveAIDelay(delay);
  }

  private remove(match: Match): void {
    if (match.expiry) clearTimeout(match.expiry);
    if (this.matches.get(match.account.id) === match) this.matches.delete(match.account.id);
  }
}

export function resolvePveTurnOrder(level: PVELevel, heroIds: string[]): number[] {
  const order = level.turnOrder.map(slot => slot === 'main' ? 0 : /^ally\d+$/.test(slot) ? Number(slot.slice(4))
    : heroIds.findIndex((id, index) => index >= level.allyCount && id === slot));
  if (order.length !== heroIds.length || new Set(order).size !== heroIds.length || order.some(id => id < 0 || id >= heroIds.length)) throw Error('关卡行动顺序配置无效');
  return order;
}

export function computePveStars(winner: string, players: { faction?: Faction; isDead: boolean }[]): number {
  if (winner !== '友方阵营') return 0;
  const allies = players.filter(p => p.faction === Faction.Ally);
  if (!allies.length) return 0;
  const dead = allies.filter(p => p.isDead).length;
  return dead === 0 ? 3 : dead === 1 ? 2 : 1;
}
