// ============================================================
// server/index.ts — 原神杀 PVP 服务器入口
// 启动: npx tsx server/index.ts
// ============================================================

/* eslint-disable @typescript-eslint/no-require-imports */
// @ts-expect-error - @types/express 未安装，tsx 运行时无影响
import express from 'express';
import { createServer } from 'http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Server as SocketIOServer } from 'socket.io';
import { getLevelAndProgress } from './AccountManager.js';
import { AccountApiClient } from './AccountApiClient.js';
import { PvpSettlementQueue, type PendingSettlement } from './PvpSettlementQueue.js';
import { PveSettlementQueue } from './PveSettlementQueue.js';
import { PveMatchService } from './PveMatchService.js';
import { RoomManager } from './RoomManager.js';
import { GameHost } from './GameHost.js';
import { ContentCatalogClient } from './ContentCatalogClient.js';
import { ChatService, registerChat } from './ChatService.js';
import { installContentCatalog, type ContentCatalog } from '../src/data/heroes.js';

const PORT = process.env.PORT ? parseInt(process.env.PORT) : 3457;

// ==================== 全局未处理异常捕获（防止服务器崩溃） ====================
process.on('uncaughtException', (err: Error) => {
  console.error('[系统] 未捕获异常:', err.message);
  console.error(err.stack);
  // 不退出进程，继续运行
});
process.on('unhandledRejection', (reason: any, _promise: Promise<any>) => {
  console.error('[系统] 未处理的 Promise 拒绝:', reason?.message || reason);
  if (reason?.stack) console.error(reason.stack);
  // 不退出进程，继续运行
});

// ==================== 创建服务 ====================
const app = express();
const httpServer = createServer(app);
const io = new SocketIOServer(httpServer, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 1e8,
});

// Express 错误处理中间件（捕获未处理异常，避免 500 崩溃）
app.use((err: any, _req: any, res: any, _next: any) => {
  console.error('[Express] 未处理错误:', err.message || err);
  res.status(500).json({ error: 'Internal Server Error' });
});

// ==================== 核心管理器 ====================
const accountManager = new AccountApiClient(
  process.env.ACCOUNT_API_URL || 'http://127.0.0.1:8080',
  process.env.GAME_SERVICE_KEY || '',
);
const contentCatalogClient = new ContentCatalogClient(process.env.ACCOUNT_API_URL || 'http://127.0.0.1:8080');
const pveSettlementQueue = new PveSettlementQueue(
  process.env.PVE_SETTLEMENT_JOURNAL || fileURLToPath(new URL('../.runtime/pve-settlements.json', import.meta.url)),
  entry => accountManager.settlePVE(entry),
);
const pveMatches = new PveMatchService(io, () => contentCatalogClient.latest(), pveSettlementQueue);
setInterval(() => { void pveSettlementQueue.flush(); }, 30000).unref();
const settlementQueue = new PvpSettlementQueue(
  process.env.SETTLEMENT_JOURNAL || fileURLToPath(new URL('../.runtime/pvp-settlements.json', import.meta.url)),
  entry => accountManager.settlePVP(entry.accountId, entry.amount, entry.role, entry.won, entry.operationId),
);
setInterval(() => { void settlementQueue.flush(); }, 30000).unref();
const roomManager = new RoomManager();
const gameHosts: Map<string, GameHost> = new Map(); // roomId → GameHost
const chatService = new ChatService(roomId => gameHosts.has(roomId) && !!roomManager.getRoom(roomId));
setInterval(() => chatService.sweep(), 60000).unref();

// ==================== 辅助映射 ====================
const tokenToSocket: Map<string, string> = new Map(); // token → socketId
const socketToToken: Map<string, string> = new Map(); // socketId → token
const socketToRoom: Map<string, string> = new Map(); // socketId → roomId

// ==================== Socket.IO 错误处理 ====================
io.engine.on('connection_error', (err: any) => {
  console.error('[Socket.IO] 引擎连接错误:', err.message || err);
});



// ==================== 选将全局状态 ====================
// 存储选将中间状态：{ roomId → { monarchIndex, monarchHeroId? } }
// 模块作用域，供 socket 处理器和 checkAllSelectedAndStart 共用
const heroSelectState = new Map<string, {
  monarchSlotIndex: number;
  monarchHeroId?: string;
  catalog: ContentCatalog;
}>();
// Selection finishes before account I/O creates a GameHost. Keep that transition exclusive.
const startingRooms = new Set<string>();
const loadingRoomCatalogs = new Set<string>();
const abandonedRoomTimers = new Map<string, ReturnType<typeof setTimeout>>();

function retainDisconnectedRoom(roomId: string, host: GameHost): void {
  if (abandonedRoomTimers.has(roomId)) return;
  const timer = setTimeout(() => {
    abandonedRoomTimers.delete(roomId);
    if (gameHosts.get(roomId) !== host || host.hasAnyHumanPlayer()) return;
    host.abort(); gameHosts.delete(roomId); roomManager.deleteRoom(roomId); heroSelectState.delete(roomId);
  }, GameHost.RECONNECT_GRACE_MS);
  timer.unref();
  abandonedRoomTimers.set(roomId, timer);
}

function cancelRoomExpiry(roomId: string): void {
  const timer = abandonedRoomTimers.get(roomId);
  if (timer) clearTimeout(timer);
  abandonedRoomTimers.delete(roomId);
}

function catalogPayload(catalog: ContentCatalog) {
  return { contentVersion: catalog.version, contentCatalog: catalog };
}

/** Keep room membership and the running match's online-player list in sync. */
function releaseGamePlayer(roomId: string, socketId: string): void {
  const host = gameHosts.get(roomId);
  host?.handleDisconnect(socketId, true);
  if (host && !host.hasAnyHumanPlayer() && !host.hasReconnectableHumanPlayer()) {
    cancelRoomExpiry(roomId);
    host.abort();
    gameHosts.delete(roomId);
    roomManager.deleteRoom(roomId);
    heroSelectState.delete(roomId);
  } else if (!roomManager.getRoom(roomId)) {
    heroSelectState.delete(roomId);
  } else if (host && !host.hasAnyHumanPlayer()) {
    retainDisconnectedRoom(roomId, host);
  }
}

// ==================== Socket.IO 事件处理 ====================

io.on('connection', (socket) => {
  let pveRequestEpoch = 0;
  const bindSession = (token: string) => {
    const oldId = tokenToSocket.get(token);
    if (oldId && oldId !== socket.id) {
      const previous = io.sockets.sockets.get(oldId);
      socketToToken.delete(oldId);
      socketToRoom.delete(oldId);
      previous?.emit('session_replaced', { reason: '账号已在另一个连接恢复对局' });
      previous?.disconnect(true);
    }
    tokenToSocket.set(token, socket.id);
    socketToToken.set(socket.id, token);
  };
  // Account I/O is asynchronous: serialize state-changing requests per connection.
  let accountQueue = Promise.resolve();
  const onAsync = (event: string, handler: (...args: any[]) => Promise<void>, errorEvent = 'error_msg') => {
    socket.on(event, (...args: any[]) => {
      const pveEpoch = event.startsWith('pve_') ? pveRequestEpoch : undefined;
      accountQueue = accountQueue.then(async () => {
        if (!socket.connected) return;
        if (pveEpoch !== undefined && pveEpoch !== pveRequestEpoch) {
          const ack = args[args.length - 1];
          if (typeof ack === 'function') ack({ success: false, reason: '请求已取消' });
          return;
        }
        const token = socketToToken.get(socket.id);
        if (token && tokenToSocket.get(token) !== socket.id) return;
        await handler(...args);
      }).catch(() => {
        console.error(`[Server] ${event}: 账号服务请求失败`);
        const failure = { success: false, reason: '账号服务暂时不可用，请稍后重试' };
        const ack = args[args.length - 1];
        if (typeof ack === 'function') ack(failure);
        else socket.emit(errorEvent, failure);
      });
    });
  };
  registerChat(socket, io, chatService, async () => {
    const token = socketToToken.get(socket.id);
    if (!token || tokenToSocket.get(token) !== socket.id) return null;
    const account = await accountManager.validateToken(token);
    const found = roomManager.findPlayer(token);
    if (!socket.connected || socketToToken.get(socket.id) !== token || tokenToSocket.get(token) !== socket.id ||
      !account || !found || !gameHosts.has(found.roomId) || socketToRoom.get(socket.id) !== found.roomId) return null;
    return { roomId: found.roomId, accountId: account.id, name: account.nickname || account.name };
  });
  console.log(`[Server] 新连接: ${socket.id}`);

  // ---------- 账号 ----------

  onAsync('signup', async (data: { name: string; password: string }) => {
    const result = await accountManager.signup(data?.name, data?.password);
    if (!socket.connected) return;
    console.log(`[Server] signup_result:`, result.success ? '成功' : result.reason);
    socket.emit('signup_result', result);
    if (result.success && result.token) {
      tokenToSocket.set(result.token, socket.id);
      socketToToken.set(socket.id, result.token);
      socket.emit('logged_in', { account: result.account, token: result.token });
    }
  }, 'signup_result');

  onAsync('login', async (data: { name: string; password: string }) => {
    const result = await accountManager.login(data?.name, data?.password);
    if (!socket.connected) return;
    console.log(`[Server] login_result:`, result.success ? '成功' : result.reason);
    socket.emit('login_result', result);
    if (result.success && result.token) {
      tokenToSocket.set(result.token, socket.id);
      socketToToken.set(socket.id, result.token);
      socket.emit('logged_in', { account: result.account, token: result.token });
    }
  }, 'login_result');

  onAsync('auth_token', async (data: { token: string }) => {
    const account = await accountManager.validateToken(data?.token);
    if (!socket.connected) return;
    if (account) {
      bindSession(data.token);
      socket.emit('logged_in', { account, token: data.token });

      try { if (pveMatches.reconnect(account.id, data.token, socket)) return; }
      catch (error) { socket.emit('pve_error', { reason: error instanceof Error ? error.message : 'PVE恢复失败' }); return; }

      // 检查是否在原位的房间中（重连）
      const found = roomManager.findPlayer(data.token);
      if (found) {
        const hasActiveGame = gameHosts.has(found.roomId);
        const roomCatalog = gameHosts.get(found.roomId)?.contentCatalog ?? heroSelectState.get(found.roomId)?.catalog;

        roomManager.reconnect(data.token);
        socketToRoom.set(socket.id, found.roomId);
        socket.join(found.roomId);

        const host = gameHosts.get(found.roomId);
        const resume = host?.handleReconnect(data.token, socket);
        if (resume) {
          cancelRoomExpiry(found.roomId);
          socket.emit('game_resume', resume);
        } else if (hasActiveGame) {
          roomManager.leaveRoom(data.token);
          socketToRoom.delete(socket.id);
          socket.leave(found.roomId);
          socket.emit('error_msg', { reason: '原对局恢复窗口已结束，请重新加入房间。' });
        } else socket.emit('reconnected', {
          ...(roomCatalog ? catalogPayload(roomCatalog) : {}),
          roomId: found.roomId,
          room: roomManager.getPublicRoom(found.roomId),
          mySlotIndex: found.slotIndex,
          hasActiveGame,
        });

        // 广播房间更新
        io.to(found.roomId).emit('room_update', {
          room: roomManager.getPublicRoom(found.roomId),
        });
      }

    } else {
      socket.emit('auth_failed', { reason: 'token无效' });
    }
  });

  socket.on('resume_game_ready', (data: { roomId?: string; resumeId?: string }) => {
    const token = socketToToken.get(socket.id);
    if (!token || tokenToSocket.get(token) !== socket.id) return;
    if (pveMatches.resumeReady(token, socket, data)) return;
    const found = roomManager.findPlayer(token);
    if (!found || found.roomId !== data?.roomId || typeof data.resumeId !== 'string') return;
    gameHosts.get(found.roomId)?.resumeReady(socket.id, data.resumeId);
  });

  onAsync('logout', async () => {
    const token = socketToToken.get(socket.id);
    if (token) {
      pveMatches.leaveSession(token, socket.id);
      await accountManager.logout(token);
      const roomId = socketToRoom.get(socket.id) || roomManager.findPlayer(token)?.roomId;
      roomManager.leaveRoom(token);
      if (roomId) {
        socket.leave(roomId);
        releaseGamePlayer(roomId, socket.id);
        const room = roomManager.getPublicRoom(roomId);
        if (room) io.to(roomId).emit('room_update', { room });
      }
      tokenToSocket.delete(token);
    }
    socketToToken.delete(socket.id);
    socketToRoom.delete(socket.id);
    socket.emit('logged_out');
  });

  onAsync('update_profile', async (data: { nickname?: string; avatar?: string }) => {
    const token = socketToToken.get(socket.id);
    if (!token) {
      socket.emit('error_msg', { reason: '请先登录' });
      return;
    }
    const result = await accountManager.updateProfile(token, data);
    if (result.success) {
      socket.emit('profile_updated', { account: result.account });
    } else {
      socket.emit('error_msg', { reason: result.reason });
    }
  });

  onAsync('get_profile', async () => {
    const token = socketToToken.get(socket.id);
    if (!token) {
      socket.emit('error_msg', { reason: '请先登录' });
      return;
    }
    const account = await accountManager.validateToken(token);
    if (account) {
      const progress = getLevelAndProgress(account.exp ?? 0);
      socket.emit('profile_data', { account, level: account.level, exp: account.exp, progress });
    }
  });

  // ---------- 房间 ----------

  socket.on('get_room_list', () => {
    socket.emit('room_list', { rooms: roomManager.getRoomList() });
  });

  onAsync('create_room', async (data: { roomName: string; password: string | null }) => {
    const token = socketToToken.get(socket.id);
    if (!token) {
      socket.emit('error_msg', { reason: '请先登录' });
      return;
    }
    const account = await accountManager.validateToken(token);
    if (!socket.connected) return;
    if (!account) {
      socket.emit('error_msg', { reason: 'token无效' });
      return;
    }
    if (pveMatches.hasAccount(account.id)) { socket.emit('error_msg', { reason: '请先退出PVE选将或对局再进入PVP房间' }); return; }

    // 检查是否已在其他房间，若有则完全退出（Socket.IO房间 + GameHost + RoomManager）
    const existing = roomManager.findPlayer(token);
    if (existing) {
      socket.leave(existing.roomId);
      socketToRoom.delete(socket.id);
      roomManager.leaveRoom(token);
      releaseGamePlayer(existing.roomId, socket.id);
      // 如果旧房间有正在运行的游戏且已无真人玩家，中止游戏
      const oldHost = gameHosts.get(existing.roomId);
      if (oldHost && !oldHost.hasAnyHumanPlayer()) {
        console.log(`[Server] 创建新房时，旧房间 ${existing.roomId} 无真人玩家，中止游戏`);
        oldHost.abort();
        gameHosts.delete(existing.roomId);
        roomManager.deleteRoom(existing.roomId);
        io.to(existing.roomId).emit('game_over', { roomId: existing.roomId, winner: 'aborted' });
      }
    }

    const roomId = roomManager.createRoom(
      token, account.name, account.id,
      account.avatar || '', account.nickname || account.name,
      data.roomName, data.password || null, 0
    );

    socketToRoom.set(socket.id, roomId);
    socket.join(roomId);

    socket.emit('room_created', {
      roomId,
      room: roomManager.getPublicRoom(roomId),
      isHost: true,
      mySlotIndex: 0,
    });

    // 同步广播房间状态，让等待页获得初始槽位数据
    io.to(roomId).emit('room_update', {
      room: roomManager.getPublicRoom(roomId),
    });
  });

  onAsync('join_room', async (data: { roomId: string; password?: string }) => {
    const token = socketToToken.get(socket.id);
    if (!token) {
      socket.emit('error_msg', { reason: '请先登录' });
      return;
    }
    const account = await accountManager.validateToken(token);
    if (!socket.connected) return;
    if (!account) {
      socket.emit('error_msg', { reason: 'token无效' });
      return;
    }
    if (pveMatches.hasAccount(account.id)) { socket.emit('error_msg', { reason: '请先退出PVE选将或对局再进入PVP房间' }); return; }

    // 检查是否已在其他房间
    const existing = roomManager.findPlayer(token);
    if (existing) {
      roomManager.leaveRoom(token);
      socket.leave(existing.roomId);
      socketToRoom.delete(socket.id);
      releaseGamePlayer(existing.roomId, socket.id);
    }

    const result = roomManager.joinRoom(data.roomId, token, account.name, account.id, account.avatar || '', account.nickname || account.name, data.password);
    if (result.success) {
      socketToRoom.set(socket.id, data.roomId);
      socket.join(data.roomId);

      socket.emit('room_joined', {
        roomId: data.roomId,
        room: roomManager.getPublicRoom(data.roomId),
        mySlotIndex: result.slotIndex,
      });

      // 广播房间更新
      io.to(data.roomId).emit('room_update', {
        room: roomManager.getPublicRoom(data.roomId),
      });
    } else {
      socket.emit('error_msg', { reason: result.reason });
    }
  });

  onAsync('leave_room', async () => {
    const token = socketToToken.get(socket.id);
    if (!token) return;

    // 先查找所在房间（leaveRoom 会删除 room，需先获取 roomId）
    const found = roomManager.findPlayer(token);
    const oldRoomId = found?.roomId ?? null;

    const roomId = roomManager.leaveRoom(token);
    // 无论房间是否被删除，都要清理 socket 映射和退出 Socket.IO 房间
    if (oldRoomId) {
      socket.leave(oldRoomId);
      releaseGamePlayer(oldRoomId, socket.id);
    }
    socketToRoom.delete(socket.id);
    socket.emit('room_left');

    if (roomId) {
      // 房间仍存在（还有其他真人），广播更新
      const room = roomManager.getPublicRoom(roomId);
      if (room) io.to(roomId).emit('room_update', { room });
    } else if (oldRoomId) {
      // 房间已删除（无真人玩家）→ 中止旧 GameHost
      const host = gameHosts.get(oldRoomId);
      if (host && !host.hasAnyHumanPlayer()) {
        console.log(`[Server] 离开房间后，房间 ${oldRoomId} 无真人玩家，中止游戏`);
        host.abort();
        gameHosts.delete(oldRoomId);
        io.to(oldRoomId).emit('game_over', { roomId: oldRoomId, winner: 'aborted' });
      }
    }
  });

  onAsync('toggle_ready', async (data: { ready: boolean }) => {
    const token = socketToToken.get(socket.id);
    if (!token) return;

    const found = roomManager.findPlayer(token);
    if (!found) return;

    roomManager.setReady(token, data.ready);

    io.to(found.roomId).emit('room_update', {
      room: roomManager.getPublicRoom(found.roomId),
    });
  });

  onAsync('set_ai_fill', async (data: { count: number }) => {
    const token = socketToToken.get(socket.id);
    if (!token) return;

    const ok = roomManager.setAIFill(token, data.count);
    if (!ok) {
      socket.emit('error_msg', { reason: '仅房主可设置AI填充' });
      return;
    }

    const found = roomManager.findPlayer(token);
    if (found) {
      io.to(found.roomId).emit('room_update', {
        room: roomManager.getPublicRoom(found.roomId),
      });
    }
  });

  // ---------- 选将 ----------

  onAsync('start_hero_select', async () => {
    const token = socketToToken.get(socket.id);
    if (!token) return;

    const found = roomManager.findPlayer(token);
    if (!found) return;

    const room = roomManager.getRoom(found.roomId);
    if (!room) return;

    // 防止竞态：如果已有活动游戏或选将已进行，拒绝重入
    if (gameHosts.has(found.roomId) || startingRooms.has(found.roomId)) return;
    if (heroSelectState.has(found.roomId)) {
      socket.emit('error_msg', { reason: '选将已在进行中' });
      return;
    }
    if (loadingRoomCatalogs.has(found.roomId)) return;

    // 检查是否是房主
    const hostSlot = room.slots.find(s => s.isHost);
    if (!hostSlot || hostSlot.token !== token) {
      socket.emit('error_msg', { reason: '仅房主可开始选将' });
      return;
    }

    // 检查准备状态
    if (!roomManager.isAllReady(found.roomId)) {
      socket.emit('error_msg', { reason: '所有玩家需准备就绪且凑满8人（含AI）' });
      return;
    }

    // A room pins its published version before any player chooses a hero. Account/content I/O
    // may let another connection leave or change readiness, so validate the room again afterwards.
    const initialSlots = JSON.stringify(room.slots);
    const initialAiFill = room.aiFill;
    let catalog: ContentCatalog;
    loadingRoomCatalogs.add(found.roomId);
    try {
      catalog = await contentCatalogClient.latest();
    } catch {
      socket.emit('error_msg', { reason: '角色资料暂时无法加载，请稍后重试。' });
      return;
    } finally {
      loadingRoomCatalogs.delete(found.roomId);
    }
    const currentRoom = roomManager.getRoom(found.roomId);
    if (!socket.connected || socketToToken.get(socket.id) !== token || tokenToSocket.get(token) !== socket.id || !currentRoom ||
      currentRoom.slots !== room.slots || currentRoom.aiFill !== initialAiFill ||
      JSON.stringify(currentRoom.slots) !== initialSlots || !roomManager.isAllReady(found.roomId) ||
      gameHosts.has(found.roomId) || startingRooms.has(found.roomId) || heroSelectState.has(found.roomId)) {
      socket.emit('error_msg', { reason: '房间状态已变化，请重新准备后开始选将。' });
      return;
    }

    // A failed/cancelled earlier selection must not leave picks that count as new answers.
    for (const slot of room.slots) slot.heroId = undefined;
    // 获取所有真人玩家
    const realSlots = room.slots.filter(s => s.token !== null);
    // 随机确定主公（从所有8个槽位中选择，包含AI；真人+AI合计必为8人）
    const all8Slots = room.slots.slice(0, 8);
    const monarchIdx = Math.floor(Math.random() * all8Slots.length);
    const monarchSlot = all8Slots[monarchIdx];
    console.log(`[Server] 房间 ${found.roomId} 主公: 槽位${monarchSlot.index} ${monarchSlot.token ? '(真人)' : '(AI)'}`);

    // 如果选中的是AI主公，服务器自动为其选将，直接进入非主公选将
    if (!monarchSlot.token) {
      const godsPool = catalog.heroes.filter(hero => hero.isGod).sort(() => Math.random() - 0.5);
      const nonGodsPool = catalog.heroes.filter(hero => !hero.isGod).sort(() => Math.random() - 0.5);
      const aiPick = [...godsPool.slice(0, 3), ...nonGodsPool.slice(0, 3)].sort(() => Math.random() - 0.5)[0];
      const monarchHero = catalog.heroes.find(hero => hero.id === aiPick.id);
      // AI君主直接将heroId写入slot
      monarchSlot.heroId = aiPick.id;
      heroSelectState.set(found.roomId, {
        monarchSlotIndex: monarchSlot.index,
        monarchHeroId: aiPick.id,
        catalog,
      });

      // 广播主公结果
      const broadcastPayload = {
        heroId: aiPick.id,
        heroName: monarchHero?.name || '???',
        heroRegion: monarchHero?.region || '',
        heroElement: monarchHero?.element || '',
        heroMaxHp: monarchHero?.maxHp || 0,
        heroGender: monarchHero?.gender || 'male',
        heroIsGod: monarchHero?.isGod || false,
      };
      for (const slot of realSlots) {
        if (slot.token) {
          const sid = tokenToSocket.get(slot.token);
          if (sid) io.to(sid).emit('hero_select_monarch_picked', { ...catalogPayload(catalog), ...broadcastPayload });
        }
      }

      // 为每个非主公真人玩家生成3候选
      const usedIds = new Set<string>([aiPick.id]);
      const allHeroes = catalog.heroes.filter(h => !usedIds.has(h.id));
      const shuffled = [...allHeroes].sort(() => Math.random() - 0.5);
      const nonMonarchRealSlots = realSlots.filter(s => s.index !== monarchSlot.index);
      let cursor = 0;
      for (const slot of nonMonarchRealSlots) {
        if (!slot.token) continue;
        const sid = tokenToSocket.get(slot.token);
        if (!sid) continue;
        const pool = shuffled.slice(cursor, cursor + 3);
        cursor += 3;
        if (pool.length === 0) {
          const fallback = catalog.heroes.filter(h => !usedIds.has(h.id));
          const fb = fallback.slice(0, 3);
          io.to(sid).emit('hero_select_start', {
            ...catalogPayload(catalog),
            candidates: fb.map(h => h.id),
            timeoutSec: 30,
            isMonarch: false,
            monarchHero: broadcastPayload,
          });
        } else {
          io.to(sid).emit('hero_select_start', {
            ...catalogPayload(catalog),
            candidates: pool.map(h => h.id),
            timeoutSec: 30,
            isMonarch: false,
            monarchHero: broadcastPayload,
          });
        }
      }
      return;
    }

    // 人类主公：发送主公候选
    heroSelectState.set(found.roomId, {
      monarchSlotIndex: monarchSlot.index,
      catalog,
    });

    const gods = catalog.heroes.filter(hero => hero.isGod).sort(() => Math.random() - 0.5);
    const nonGods = catalog.heroes.filter(hero => !hero.isGod).sort(() => Math.random() - 0.5);
    const monarchCandidates = [
      ...gods.slice(0, 3).map(h => h.id),
      ...nonGods.slice(0, 3).map(h => h.id),
    ];

    const monarchSocketId = tokenToSocket.get(monarchSlot.token!);
    if (monarchSocketId) {
      io.to(monarchSocketId).emit('hero_select_start', {
        ...catalogPayload(catalog),
        candidates: monarchCandidates,
        timeoutSec: 30,
        isMonarch: true,
      });
    }

    // 通知其他玩家等待
    for (const slot of realSlots) {
      if (slot !== monarchSlot && slot.token) {
        const sid = tokenToSocket.get(slot.token);
        if (sid) {
          io.to(sid).emit('hero_select_waiting', {
            ...catalogPayload(catalog),
            monarchPlayerName: monarchSlot.accountName || '主公',
            timeoutSec: 30,
          });
        }
      }
    }
  });

  // 主公选将
  onAsync('select_monarch_hero', async (data: { heroId: string }) => {
    const token = socketToToken.get(socket.id);
    if (!token) return;

    const found = roomManager.findPlayer(token);
    if (!found) return;

    // 防止竞态：如果游戏已启动，拒绝重入
    if (gameHosts.has(found.roomId)) return;

    const state = heroSelectState.get(found.roomId);
    if (!state) return;

    const room = roomManager.getRoom(found.roomId);
    if (!room) return;

    // 确认是主公
    const monarchSlot = room.slots.find(s => s.index === state.monarchSlotIndex);
    if (!monarchSlot || monarchSlot.token !== token) {
      socket.emit('error_msg', { reason: '只有主公可以选择武将' });
      return;
    }

    const monarchHero = state.catalog.heroes.find(hero => hero.id === data?.heroId);
    if (!monarchHero) {
      socket.emit('error_msg', { reason: '所选角色不在本局配置中，请重新选择。' });
      return;
    }

    // 存储主公选择
    state.monarchHeroId = data.heroId;
    roomManager.setHero(token, data.heroId);

    const realSlots = room.slots.filter(s => s.token !== null);

    // 广播主公选择结果
    for (const slot of realSlots) {
      if (slot.token) {
        const sid = tokenToSocket.get(slot.token);
        if (sid) {
          io.to(sid).emit('hero_select_monarch_picked', {
            ...catalogPayload(state.catalog),
            heroId: data.heroId,
            heroName: monarchHero?.name || '???',
            heroRegion: monarchHero?.region || '',
            heroElement: monarchHero?.element || '',
            heroMaxHp: monarchHero?.maxHp || 0,
            heroGender: monarchHero?.gender || 'male',
            heroIsGod: monarchHero?.isGod || false,
          });
        }
      }
    }

    // 为每个非主公真人玩家生成3个候选
    const usedIds = new Set<string>([data.heroId]);
    const allNonGods = state.catalog.heroes.filter(hero => !hero.isGod);
    const allGods = state.catalog.heroes.filter(hero => hero.isGod);
    const remaining = [...allNonGods, ...allGods].filter(h => !usedIds.has(h.id));

    const nonMonarchRealSlots = realSlots.filter(s => s !== monarchSlot);
    const shuffled = [...remaining].sort(() => Math.random() - 0.5);

    let cursor = 0;
    for (const slot of nonMonarchRealSlots) {
      if (!slot.token) continue;
      const sid = tokenToSocket.get(slot.token);
      if (!sid) continue;

      // 每人3个候选
      const candidates = shuffled.slice(cursor, cursor + 3).map(h => h.id);
      cursor += 3;

      io.to(sid).emit('hero_select_start', {
        ...catalogPayload(state.catalog),
        candidates,
        timeoutSec: 30,
        isMonarch: false,
        monarchHero: {
          heroId: data.heroId,
          heroName: monarchHero?.name || '???',
          heroRegion: monarchHero?.region || '',
          heroElement: monarchHero?.element || '',
          heroMaxHp: monarchHero?.maxHp || 0,
          heroGender: monarchHero?.gender || 'male',
          heroIsGod: monarchHero?.isGod || false,
        },
      });
    }
    // 主公选完后检查是否所有真人已选好，若是则直接启动（无其他真人时）
    checkAllSelectedAndStart(found.roomId, token);
  });

  onAsync('select_hero', async (data: { heroId: string }) => {
    const token = socketToToken.get(socket.id);
    if (!token) return;

    const found = roomManager.findPlayer(token);
    if (!found) return;

    // 防止竞态：如果游戏已对该房间启动，拒绝重复操作
    if (gameHosts.has(found.roomId)) return;

    const selection = heroSelectState.get(found.roomId);
    if (!selection || !selection.catalog.heroes.some(hero => hero.id === data?.heroId)) {
      socket.emit('error_msg', { reason: '所选角色不在本局配置中，请重新选择。' });
      return;
    }

    roomManager.setHero(token, data.heroId);

    // 检查是否所有人都选好了
    checkAllSelectedAndStart(found.roomId, token);
  });

  // ---------- 游戏交互 ----------

  socket.on('prompt_response', (data: { requestId: string; result: any }) => {
    // 由 RemotePlayerDriver 直接监听处理（在 GameHost 中创建）
    // 这里不需要额外处理
  });

  // ---------- 正式PVE：服务端选将、执行和结算 ----------
  const withPveAccount = (handler: (account: NonNullable<Awaited<ReturnType<typeof accountManager.validateToken>>>, token: string, data: any) => Promise<void> | void) =>
    async (data: any, ack?: (result: any) => void) => {
      try {
        const epoch = pveRequestEpoch;
        const token = socketToToken.get(socket.id);
        const account = token ? await accountManager.validateToken(token) : null;
        if (epoch !== pveRequestEpoch) {
          if (typeof ack === 'function') ack({ success: false, reason: '请求已取消' });
          return;
        }
        if (!account || !token || !socket.connected || socketToToken.get(socket.id) !== token || tokenToSocket.get(token) !== socket.id) throw Error('请先登录');
        await handler(account, token, data);
        ack?.({ success: true });
      } catch (error) {
        const result = { success: false, reason: error instanceof Error ? error.message : 'PVE请求失败' };
        if (typeof ack === 'function') ack(result); else socket.emit('pve_error', result);
      }
    };
  onAsync('pve_prepare', withPveAccount(async (account, token, data) => {
    const inPvp = roomManager.getRoomList().some(room => roomManager.getRoom(room.id)?.slots.some(slot => slot.accountId === account.id));
    if (inPvp) throw Error('请先退出PVP房间再进入PVE');
    await pveMatches.prepare(account, token, socket, data?.levelId, data?.aiDelayMs);
  }));
  onAsync('pve_pick', withPveAccount((account, _token, data) => pveMatches.pick(account.id, socket, data)));
  // Cancellation must bypass the account I/O queue; otherwise a late preparation
  // could reopen the page before its queued leave is allowed to run.
  socket.on('pve_leave', (data?: { matchId?: string }, ack?: (result: any) => void) => {
    pveRequestEpoch++;
    const token = socketToToken.get(socket.id);
    const authorized = !!token && tokenToSocket.get(token) === socket.id;
    if (authorized) pveMatches.leaveSession(token!, socket.id, data?.matchId);
    if (typeof ack === 'function') ack({ success: authorized });
  });
  onAsync('pve_set_ai_delay', withPveAccount((account, _token, data) => pveMatches.setAIDelay(account.id, socket.id, data?.aiDelayMs)));

  // Retire browser-authored rewards. Only a completed authoritative match can reach Java settlement.
  for (const event of ['add_exp', 'save_pve_stars']) socket.on(event, (_data: unknown, ack?: (result: any) => void) => {
    const failure = { success: false, reason: 'PVE奖励由服务端对局结算，客户端不能上报经验或星数' };
    if (typeof ack === 'function') ack(failure); else socket.emit('error_msg', failure);
  });

  // ---------- 设置同步（BGM/语音/AI速度） ----------
  onAsync('save_settings', async (data: Record<string, any>, ack?: (result: any) => void) => {
    const token = socketToToken.get(socket.id);
    if (!token) { ack?.({ success: false, reason: '未登录' }); return; }
    const ok = await accountManager.saveSettings(token, data);
    ack?.({ success: ok });
  });

  // ---------- 断线 ----------

  socket.on('disconnect', () => {
    console.log(`[Server] 断线: ${socket.id}`);
    pveMatches.disconnect(socket.id);

    const roomId = socketToRoom.get(socket.id);
    if (roomId) {
      const host = gameHosts.get(roomId);
      if (host) {
        host.handleDisconnect(socket.id);
        // Keep the last player's room alive for the same recovery window as its driver.
        if (!host.hasAnyHumanPlayer()) {
          retainDisconnectedRoom(roomId, host);
        }
      }

      // 标记断开（不掉出房间）
      const token = socketToToken.get(socket.id);
      if (token) {
        roomManager.disconnect(token);
      }

      io.to(roomId).emit('room_update', {
        room: roomManager.getPublicRoom(roomId),
      });
    }
    const token = socketToToken.get(socket.id);
    if (token && tokenToSocket.get(token) === socket.id) tokenToSocket.delete(token);
    socketToToken.delete(socket.id);
    socketToRoom.delete(socket.id);
  });
});



// ==================== 选将完成检查 ====================

/** 检查是否所有真人已选好武将，若是则统一启动游戏 */
function checkAllSelectedAndStart(roomId: string, _token: string): void {
  if (startingRooms.has(roomId) || gameHosts.has(roomId)) return;
  const room = roomManager.getRoom(roomId);
  if (!room) { console.log('[DEBUG:select] room not found:', roomId); return; }

  const realSlots = room.slots.filter(s => s.token !== null);
  const selectedSlots = realSlots.filter(s => s.heroId);
  const heroSummary = realSlots.map(s => `${s.accountName || '?'}:${s.heroId || 'none'}`).join(',');
  console.log(`[DEBUG:select] room=${roomId} slots=${realSlots.length} selected=${selectedSlots.length} heroes=[${heroSummary}]`);
  const allSelected = realSlots.every(s => s.heroId);
  if (!allSelected) { console.log('[DEBUG:select] NOT all selected, waiting...'); return; }

  const selectState = heroSelectState.get(roomId);
  if (!selectState) {
    // 选将状态已被并发请求清空，忽略此次重复触发
    console.warn(`[Server] select_hero 重复触发被忽略: room=${roomId}`);
    return;
  }

  const monarchSlotIndex = selectState.monarchSlotIndex;
  startingRooms.add(roomId);
  heroSelectState.delete(roomId);

  // 广播选将结果
  io.to(roomId).emit('hero_select_result', {
    ...catalogPayload(selectState.catalog),
    picks: realSlots.map(s => ({ slotIndex: s.index, heroId: s.heroId, name: s.accountName })),
  });

  // 启动游戏（带错误处理）
  startGameForRoom(roomId, monarchSlotIndex, selectState.catalog).catch(err => {
    console.error(`[Server] 启动游戏失败(${roomId}):`, err?.message || err);
    io.to(roomId).emit('game_over', { roomId, error: String(err?.message || err) });
  }).finally(() => startingRooms.delete(roomId));
}

/** 判断某角色是否属于胜利方 */
function isWinnerRole(role: string, winner: string): boolean {
  if (winner.includes('反贼')) return role === 'Rebel';
  if (winner.includes('内奸')) return role === 'Traitor';
  if (winner.includes('主公') || winner.includes('忠臣')) return role === 'Monarch' || role === 'Minister';
  return false;
}

// ==================== 启动游戏 ====================

async function startGameForRoom(roomId: string, monarchSlotIndex: number | undefined, catalog: ContentCatalog): Promise<void> {
  // 防御性检查：禁止对已有 GameHost 的房间重复启动游戏（防止竞态条件）
  if (gameHosts.has(roomId)) {
    console.warn(`[startGameForRoom] 房间 ${roomId} 已有活动游戏，忽略重复启动`);
    return;
  }
  if (monarchSlotIndex === undefined) {
    console.error(`[startGameForRoom] 房间 ${roomId} monarchSlotIndex 为 undefined，回退到随机分配身份`);
  }
  try {
    const room = roomManager.getRoom(roomId);
    if (!room) return;
    const initialSlots = JSON.stringify(room.slots);
    const initialAiFill = room.aiFill;

    // 收集未分配的非神英雄给AI（排除已有heroId的AI，如AI主公）
    const usedHeroIds = new Set<string>();
    let aiAlreadyHasHero = 0;
    for (const slot of room.slots) {
      if (slot.heroId) {
        usedHeroIds.add(slot.heroId);
        // 统计已有heroId的AI数量（选将阶段确定的AI主公等）
        if (!slot.token) aiAlreadyHasHero++;
      }
    }

    const availableForAI = catalog.heroes.filter(hero => !hero.isGod && !usedHeroIds.has(hero.id)).sort(() => Math.random() - 0.5);
    const neededAiCount = room.aiFill - aiAlreadyHasHero;
    const aiHeroIds = availableForAI.slice(0, neededAiCount).map(h => h.id);

    // 构建真人玩家的 accountMap（token → account），使 GameHost 能正确显示玩家名
    const accountMap = new Map<string, Omit<import('./AccountManager.js').Account, 'passwordHash'>>();
    await Promise.all(room.slots.filter(slot => slot.token).map(async slot => {
      const token = slot.token!;
      const acct = await accountManager.validateToken(token);
      if (!acct) throw new Error('玩家登录已失效，请重新登录后开始对局');
      accountMap.set(token, acct);
    }));
    const currentRoom = roomManager.getRoom(roomId);
    if (!currentRoom || currentRoom.slots !== room.slots || currentRoom.aiFill !== initialAiFill ||
      JSON.stringify(currentRoom.slots) !== initialSlots || gameHosts.has(roomId)) {
      io.to(roomId).emit('error_msg', { reason: '房间成员已变化，请重新开始选将' });
      return;
    }

    // 创建 GameHost
    const host = new GameHost(
      roomId,
      io,
      room.slots,
      room.aiFill,
      accountMap,
      tokenToSocket,
      monarchSlotIndex,
      catalog,
    );

    gameHosts.set(roomId, host);
    await host.initGame(aiHeroIds);
    if (gameHosts.get(roomId) !== host) return;

    // 根据君主槽位索引设置游戏中的主公角色
    // monarchSlotIndex 是 room.slots 中的槽位索引 (0-7)
    // GameHost 内部会通过 playerSlotMap 映射到正确的 playerId
    if (monarchSlotIndex !== undefined) {
      host.setMonarchPlayerId(monarchSlotIndex);
      console.log(`[GameHost] 主公: 槽位=${monarchSlotIndex}`);
    }

    // 通知每个真人玩家游戏开始（按视角脱敏发送玩家列表）
    console.log(`[DEBUG:game_start] 准备发送game_start，room=${roomId}, slots=${room.slots.length}, gameHost已创建`);
    for (const slot of room.slots) {
      if (slot.token) {
        const socketId = tokenToSocket.get(slot.token);
        if (socketId) {
          const playerId = host.getPlayerIdForSocketId(socketId);
          if (playerId !== undefined) {
            const sanitizedPlayers = host.getSanitizedPlayers(playerId);
            io.to(socketId).emit('game_start', {
              ...catalogPayload(host.contentCatalog),
              roomId,
              players: sanitizedPlayers,
              yourPlayerId: playerId,
              monarchRegion: host.getMonarchRegion(),
              drawPileCount: host.deckPileCount,
            });
          }
        }
      }
    }

    // 启动游戏循环（异步，不阻塞）
    const matchId = randomUUID();
    host.start().then(async () => {
      if (gameHosts.get(roomId) !== host) return;
      console.log(`[GameHost] 房间 ${roomId} 游戏结束，胜利方: ${host.winner || '未知'}`);

      // 中途退出/非正常结束不计算经验
      if (host.winner === 'aborted' || !host.winner) {
        console.log(`[GameHost] 房间 ${roomId} 非正常结束，跳过经验计算`);
        return;
      }

      // 计算经验值并更新账号（逃跑玩家跳过写库）
      const expList = host.computeExpForAllPlayers();
      const resultData = host.getGameResultData();
      const settlements: PendingSettlement[] = [];
      if (expList && resultData) {
        for (const exp of expList) {
          const player = resultData.players.find(p => p.playerId === exp.playerId);
          if (player?.accountId && !player.isAI && !exp.escaped) {
            settlements.push({ accountId: player.accountId, operationId: matchId,
              amount: exp.totalExp, role: player.role, won: isWinnerRole(player.role, host.winner || '') });
          }
        }
      }
      settlementQueue.enqueue(settlements);
      const settled = await Promise.all(settlements.map(entry => settlementQueue.attempt(entry)));
      let settlementPending = false;
      let expByPlayerId: Record<number, { baseExp: number; bonusExp: number; totalExp: number; oldLevel: number; newLevel: number; leveledUp: boolean; escaped: boolean }> = {};
      if (expList && resultData) {
        for (const exp of expList) {
          const player = resultData.players.find(p => p.playerId === exp.playerId);
          if (player && player.token && !player.isAI) {
            if (exp.escaped) {
              // 逃跑者：下发 0 经验但不写入数据库
              expByPlayerId[exp.playerId] = {
                baseExp: 0,
                bonusExp: 0,
                totalExp: 0,
                oldLevel: 0,
                newLevel: 0,
                leveledUp: false,
                escaped: true,
              };
            } else {
              // Java commits experience and role statistics in one idempotent transaction.
              const entry = settlements.find(item => item.accountId === player.accountId);
              const result = entry ? settled[settlements.indexOf(entry)] : null;
              if (!result) settlementPending = true;
              if (result) {
                expByPlayerId[exp.playerId] = {
                  baseExp: exp.baseExp,
                  bonusExp: exp.bonusExp,
                  totalExp: result.totalExp,  // 账号累积总量（非本局增量）
                  oldLevel: result.oldLevel,
                  newLevel: result.newLevel,
                  leveledUp: result.leveledUp,
                  escaped: false,
                };
              }
            }
          }
        }
      }

      // 收集所有玩家的真实身份（游戏结束，身份全部公开）
      const playerRoles: Record<number, string> = {};
      if (resultData) {
        for (const p of resultData.players) {
          playerRoles[p.playerId] = p.role;
        }
      }

      io.to(roomId).emit('game_over', {
        roomId,
        winner: host.winner,
        killStats: resultData?.killStats ?? {},
        expByPlayerId,
        escapedPlayerIds: resultData?.escapedPlayerIds ?? [],
        playerRoles,
        settlementPending,
      });
      gameHosts.delete(roomId);
      roomManager.deleteRoom(roomId);
    }).catch(err => {
      if (gameHosts.get(roomId) !== host) return;
      console.error(`[GameHost] 房间 ${roomId} 游戏异常:`, err);
      io.to(roomId).emit('game_over', { roomId, error: String(err) });
      gameHosts.delete(roomId);
      roomManager.deleteRoom(roomId);
    }).finally(() => host.abort());
  } catch (err: any) {
    console.error(`[startGameForRoom] 房间 ${roomId} 初始化失败:`, err?.message || err);
    console.error(err?.stack);
    io.to(roomId).emit('game_over', { roomId, error: String(err?.message || err) });
    gameHosts.delete(roomId);
    roomManager.deleteRoom(roomId);
  }
}

// ==================== HTTP API ====================

app.get('/api/health', (_req: any, res: any) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// ==================== 启动 ====================

try {
  if (!await accountManager.health()) throw new Error('账号服务未就绪');
  const catalog = installContentCatalog(await contentCatalogClient.latest());
  console.log(`[Content] 已载入数据库角色配置 ${catalog.version}，${catalog.heroes.length} 位角色`);
} catch {
  console.error('Java 账号或角色配置服务未就绪，请先运行 npm run backend，或使用 npm start');
  process.exit(1);
}
void settlementQueue.flush();
void pveSettlementQueue.flush();
httpServer.listen(PORT, () => {
  console.log('========================================');
  console.log(`  原神杀 PVE/PVP 服务器已启动`);
  console.log(`  地址: http://localhost:${PORT}`);
  console.log(`  WebSocket: ws://localhost:${PORT}`);
  console.log('========================================');
});
