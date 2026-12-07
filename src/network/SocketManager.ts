// ============================================================
// SocketManager.ts — Socket.IO 客户端单例
// ============================================================

import { io, Socket } from 'socket.io-client';
import { installContentCatalog } from '../data/heroes';
import { syncPVEStarsFromServer } from '../data/PVELevels';

const CATALOG_EVENTS = new Set([
  'hero_select_start', 'hero_select_waiting', 'hero_select_monarch_picked',
  'hero_select_result', 'pve_hero_select', 'game_start', 'game_resume',
]);
const MATCH_DATA_EVENTS = new Set(['game_event', 'prompt', 'prompt_closed', 'game_over', 'game_resume_state']);

/** 客户端等级进度计算（与服务器 AccountManager 一致） */
function buildCumulative(): { level: number; totalExp: number }[] {
  const cumul: { level: number; totalExp: number }[] = [];
  let total = 0;
  cumul.push({ level: 1, totalExp: 0 });
  for (let lv = 1; lv < 60; lv++) {
    let need: number;
    if (lv <= 55) { need = lv * 100; }
    else if (lv === 56) { need = 56000; }
    else if (lv === 57) { need = 57000; }
    else if (lv === 58) { need = 58000; }
    else { need = 59000; }
    total += need;
    cumul.push({ level: lv + 1, totalExp: total });
  }
  return cumul;
}
const CUMULATIVE = buildCumulative();

function getLevelAndProgress(exp: number): { level: number; currentExp: number; nextExp: number } {
  for (let i = CUMULATIVE.length - 1; i >= 0; i--) {
    if (exp >= CUMULATIVE[i].totalExp) {
      const next = i + 1 < CUMULATIVE.length ? CUMULATIVE[i + 1] : null;
      return {
        level: CUMULATIVE[i].level,
        currentExp: exp - CUMULATIVE[i].totalExp,
        nextExp: next ? next.totalExp - CUMULATIVE[i].totalExp : 0,
      };
    }
  }
  return { level: 1, currentExp: 0, nextExp: 100 };
}

export type EventHandler = (data: any) => void;

class SocketManager {
  private socket: Socket | null = null;
  private eventHandlers: Map<string, Set<EventHandler>> = new Map();
  private reconnectCallbacks: Array<() => void> = [];
  private _isConnected = false;
  private _account: { id: string; name: string; nickname?: string; avatar?: string; level?: number; exp?: number; currentLevelExp?: number; nextLevelExp?: number; pveStars?: Record<number, number> } | null = null;
  private _token: string | null = null;
  private contentBlocked = false;

  /** 连接到服务器 */
  connect(url?: string): void {
    if (this.socket) {
      if (!this.socket.connected) this.socket.connect();
      return;
    }

    // 开发环境通过 Vite proxy 连接（同端口3000），生产环境连同源或自定义地址
    const serverUrl = url || window.location.origin;
    console.log(`[SocketManager] 连接服务器: ${serverUrl}`);

    this.socket = io(serverUrl, {
      transports: ['polling', 'websocket'],
      reconnection: true,
      reconnectionAttempts: 20,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      timeout: 10000,
      upgrade: true,
    });

    this.socket.on('connect', () => {
      this._isConnected = true;
      console.log('[SocketManager] 已连接:', this.socket?.id);
      this.emitLocal('__connected');

      // 如果有token，自动重新认证
      if (this._token) {
        this.socket?.emit('auth_token', { token: this._token });
      }
    });

    this.socket.on('disconnect', (reason) => {
      this._isConnected = false;
      console.log(`[SocketManager] 断线: ${reason}`);
      this.emitLocal('__disconnected');
    });

    this.socket.on('connect_error', (err) => {
      console.error(`[SocketManager] 连接失败:`, err.message);
      this.emitLocal('__connection_error', { reason: err.message });
    });

    this.socket.io.on('reconnect', () => {
      console.log('[SocketManager] 重连成功');
      this.emitLocal('__reconnected');
      for (const cb of this.reconnectCallbacks) cb();
    });

    // 服务器事件透传
    const serverEvents = [
      'login_result', 'signup_result', 'logged_in', 'logged_out', 'auth_failed',
      'profile_updated', 'profile_data',
      'room_list', 'room_created', 'room_joined', 'room_left',
      'room_update', 'error_msg', 'reconnected',
      'hero_select_start', 'hero_select_result',
      'hero_select_waiting', 'hero_select_monarch_picked', 'pve_hero_select', 'pve_error',
      'game_start', 'game_resume', 'game_resume_state', 'game_event', 'game_over', 'session_replaced',
      'chat_message',
      'prompt', 'prompt_closed',  // RemotePlayerDriver请求与结束通知
    ];

    for (const event of serverEvents) {
      this.socket.on(event, (data: any) => {
        if (CATALOG_EVENTS.has(event) || (event === 'reconnected' && data?.contentCatalog)) {
          try {
            if (!data?.contentCatalog || data.contentVersion !== data.contentCatalog.version) {
              throw new Error('角色配置版本缺失或不一致');
            }
            // Keep dispatch synchronous: the server may send the first prompt immediately
            // after game_start, and every listener must already see this match's catalog.
            installContentCatalog(data.contentCatalog);
            // Selection previews may be valid after a rejected match, but only a validated
            // game_start permits live match events and player prompts again.
            if (event === 'game_start' || event === 'game_resume') this.contentBlocked = false;
          } catch {
            this.contentBlocked = true;
            this.emitLocal('__content_error', { reason: '角色资料版本不匹配，请返回房间重新进入。' });
            this.emitLocal('error_msg', { reason: '角色资料版本无法加载，请刷新页面后重新加入。' });
            return;
          }
        }
        if (this.contentBlocked && MATCH_DATA_EVENTS.has(event)) return;
        // Authentication payloads contain bearer tokens; keep them out of logs.
        if (!['login_result', 'signup_result', 'logged_in'].includes(event)) {
          console.log(`[SocketManager] 收到服务端事件: "${event}"`);
        }
        this.emitLocal(event, data);
      });
    }

    // 冗余：直接在socket上监听认证事件，绕过自定义事件系统
    this.socket.on('login_result', (data: any) => {
      if (data?.success && data?.account && data?.token) {
        console.log('[SocketManager] 冗余登录hook触发，设置token');
        this.setAccount(data.account);
        this.setToken(data.token);
      }
    });

    this.socket.on('signup_result', (data: any) => {
      if (data?.success && data?.account && data?.token) {
        console.log('[SocketManager] 冗余注册hook触发，设置token');
        this.setAccount(data.account);
        this.setToken(data.token);
      }
    });
  }

  /** 发送事件 */
  emit(event: string, data?: any): void {
    if (this.socket?.connected) {
      this.socket.emit(event, data);
    } else {
      console.warn(`[SocketManager] 未连接，无法发送 ${event}`);
    }
  }

  /** 发送事件并等待服务端ack回调 */
  emitWithAck(event: string, data?: any): Promise<any> {
    return new Promise((resolve) => {
      if (this.socket?.connected) {
        this.socket.timeout(10000).emit(event, data, (error: Error | null, ack: any) =>
          resolve(error ? { success: false, reason: '服务器响应超时，请稍后重试' } : ack));
      } else {
        console.warn(`[SocketManager] 未连接，无法发送 ${event}`);
        resolve(null);
      }
    });
  }

  /** Chat acknowledgments expire so a lost connection cannot leave the composer pending forever. */
  requestChat(event: 'chat_send' | 'chat_history', data: unknown): Promise<any> {
    return new Promise(resolve => {
      if (!this.socket?.connected) { resolve({ success: false, reason: '连接已断开，请重连后重试' }); return; }
      this.socket.timeout(5000).emit(event, data, (error: Error | null, result: unknown) => {
        resolve(error ? { success: false, reason: '确认超时，可点击重试' } : result);
      });
    });
  }

  /** 主动断开连接（PVP离开时调用） */
  disconnect(): void {
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
      this._isConnected = false;
    }
    this.eventHandlers.clear();
    this.contentBlocked = false;
  }

  /** 监听服务器事件 */
  on(event: string, handler: EventHandler): () => void {
    if (!this.eventHandlers.has(event)) {
      this.eventHandlers.set(event, new Set());
    }
    this.eventHandlers.get(event)!.add(handler);
    return () => {
      this.eventHandlers.get(event)?.delete(handler);
    };
  }

  /** 监听一次 */
  once(event: string, handler: EventHandler): void {
    const wrapper = (data: any) => {
      handler(data);
      this.off(event, wrapper);
    };
    this.on(event, wrapper);
  }

  /** 取消监听 */
  off(event: string, handler: EventHandler): void {
    this.eventHandlers.get(event)?.delete(handler);
  }

  /** 清除本局游戏相关的所有本地监听器（game_event, prompt, game_start, game_over等），防止下局数据残留 */
  removeGameListeners(): void {
    const gameEvents = ['game_event', 'prompt', 'game_start', 'game_over', '__content_error',
      'hero_select_start', 'hero_select_result', 'hero_select_waiting', 'hero_select_monarch_picked', 'pve_hero_select', 'pve_error'];
    for (const event of gameEvents) {
      const handlers = this.eventHandlers.get(event);
      if (handlers) {
        console.log(`[SocketManager] 清除 ${event} 监听器: ${handlers.size} 个`);
        handlers.clear();
      }
    }
  }

  /** 注册重连回调 */
  onReconnect(cb: () => void): () => void {
    this.reconnectCallbacks.push(cb);
    return () => {
      this.reconnectCallbacks = this.reconnectCallbacks.filter(c => c !== cb);
    };
  }

  /** 发送 prompt 响应 */
  respond(requestId: string, result: any): void {
    this.emit('prompt_response', { requestId, result });
  }

  /** Another tab owns this saved session; stop this connection without deleting its shared token. */
  releaseReplacedSession(): void {
    this._token = null;
    this.setAccount(null);
    this._isConnected = false;
    this.socket?.disconnect();
    this.contentBlocked = true;
  }

  /** 内部事件触发 */
  private emitLocal(event: string, data?: any): void {
    const handlers = this.eventHandlers.get(event);
    const count = handlers?.size || 0;
    // 仅对关键事件打日志
    if (['game_start', 'game_over', 'hero_select_start', 'hero_select_result', 'select_hero', 'select_monarch_hero'].includes(event)) {
      console.log(`[SocketManager] emitLocal("${event}") → handler数: ${count}`, data ? JSON.stringify(data).substring(0, 200) : '');
    }
    if (count === 0 && event !== 'game_event') {
      console.warn(`[SocketManager] ⚠ 没有处理器监听 "${event}" 事件！`);
    }
    if (handlers) {
      for (const handler of handlers) {
        try {
          handler(data);
        } catch (e) {
          console.error(`[SocketManager] ${event} 处理错误:`, e);
        }
      }
    }
  }

  // ---- 便捷方法 ----
  get account() { return this._account; }
  get token() { return this._token; }
  get isConnected() { return this._isConnected; }
  get socketId() { return this.socket?.id || null; }

  setAccount(account: { id: string; name: string; nickname?: string; avatar?: string; level?: number; exp?: number; currentLevelExp?: number; nextLevelExp?: number; pveStars?: Record<number, number> } | null) {
    if (account && typeof account.exp === 'number' && (account.currentLevelExp === undefined || account.nextLevelExp === undefined)) {
      // 自动从累计经验计算当前等级进度
      const progress = getLevelAndProgress(account.exp);
      account.currentLevelExp = progress.currentExp;
      account.nextLevelExp = progress.nextExp;
      if (account.level === undefined) account.level = progress.level;
    }
    if (!account || this._account?.id !== account.id || account.pveStars !== undefined) syncPVEStarsFromServer(account?.pveStars ?? {});
    this._account = account;
  }

  setToken(token: string | null) {
    this._token = token;
    if (token) {
      sessionStorage.setItem('genshin_card_token', token);
    } else {
      sessionStorage.removeItem('genshin_card_token');
    }
  }

  getSavedToken(): string | null {
    return sessionStorage.getItem('genshin_card_token');
  }
}

export const socketManager = new SocketManager();
