// ============================================================
// main.ts — 原神杀网页游戏总入口（多页面路由 + PVP网络）
// ============================================================

import './ui/main.css';
import './ui/home.css';
import './ui/chapters.css';
import './ui/match.css';
import './ui/game.css';
import './ui/login.css';
import './ui/travel.css';
import './ui/pvp-lobby.css';
import './ui/pvp-waiting.css';
import './ui/pvp-hero-select.css';
import './ui/battle-polish.css';
import './ui/battle-feedback.css';
import './ui/battle-responsive.css';
import './ui/battle-seats.css';
import './ui/battle-identity.css';
import './ui/battle-hud.css';
import './ui/pvp-battle.css';

import { router, RouteState } from './ui/router';
import { HomePage } from './ui/HomePage';
import { ChaptersPage } from './ui/ChaptersPage';
import { MatchPage } from './ui/MatchPage';
import { WaitingPage } from './ui/WaitingPage';
import { GamePage } from './ui/GamePage';
import { LoginPage } from './ui/LoginPage';
import { socketManager } from './network/SocketManager';
import { installContentCatalog, loadContentCatalog } from './data/heroes';

// ---------- 应用入口 ----------
class App {
  private appEl: HTMLElement;
  private pages = new Map<string, { show: () => void; hide: () => void; onEnter?: (s: RouteState) => void }>();
  private currentPage: string | null = null;

  private homePage!: HomePage;
  private chaptersPage!: ChaptersPage;
  private matchPage!: MatchPage;
  private waitingPage!: WaitingPage;
  private gamePage!: GamePage;
  private loginPage!: LoginPage;

  constructor() {
    this.appEl = document.getElementById('app')!;
  }

  init(): void {
    this.homePage = new HomePage();
    this.chaptersPage = new ChaptersPage();
    this.matchPage = new MatchPage();
    this.waitingPage = new WaitingPage();
    this.gamePage = new GamePage();
    this.loginPage = new LoginPage();

    this.registerPage('home', this.homePage);
    this.registerPage('chapters', this.chaptersPage);
    this.registerPage('match', this.matchPage);
    this.registerPage('waiting', this.waitingPage);
    this.registerPage('game', this.gamePage);
    this.registerPage('login', this.loginPage);

    router.onNavigate((state) => {
      this.switchPage(state);
    });

    // 连接 PVP 服务器
    socketManager.connect();
    socketManager.on('__connected', () => {
      console.log('%c原神杀 v2.0%c 已启动 · PVP服务器已连接', 'font-size:20px;color:#ffd700;', '');
      // 尝试自动登录
      const savedToken = socketManager.getSavedToken();
      if (savedToken) {
        socketManager.setToken(savedToken);
      }
    });

    socketManager.on('logged_in', (data: any) => {
      if (data?.account) {
        socketManager.setAccount(data.account);
        socketManager.setToken(data.token);
        console.log('[App] 已登录:', data.account.name, '当前页:', this.currentPage);
        // 登录成功统一进入主页
        if (this.currentPage === 'login') {
          console.log('[App] 从登录页自动跳转到 home');
          router.navigate('home');
        }
      }
    });

    socketManager.on('auth_failed', () => {
      socketManager.setToken(null);
    });

    socketManager.on('pve_hero_select', (data: any) => {
      if (data.resuming === true && this.currentPage !== 'game') router.navigate('game', { mode: 'pve', roomId: data.matchId, pveSelection: data });
    });

    socketManager.on('game_resume', (data: any) => {
      // Re-enter in place: hiding the active GamePage would intentionally leave its room.
      if (this.currentPage === 'game') this.gamePage.resumePVP(data);
      else router.navigate('game', { mode: data.mode === 'pve' ? 'pve' : 'pvp', roomId: data.roomId, resume: data });
    });
    socketManager.on('session_replaced', () => {
      socketManager.releaseReplacedSession();
      // The old socket is already revoked server-side. Tear down its local requests.
      router.navigate('login');
    });

    // Waiting-room restoration does not restart a selection or create a second match.
    socketManager.on('reconnected', (data: any) => {
      console.log('[App] 服务器重连旧房间:', data.roomId, '当前页:', this.currentPage);
      // 不自动跳转 — 让用户自己决定是否回到旧房间
      // 如果想恢复旧房间，可以导航到 waiting 页面：
      // router.navigate('waiting', { roomId: data.roomId, ... });
    });

    // 启动时先进入登录页（有 token 的话会通过 auth_token 自动登录跳转）
    this.switchPage({ page: 'login' });

    console.log('%c原神杀 v2.0%c 已启动', 'font-size:20px;color:#ffd700;', '');
    console.log('模式：PVE闯关 + PVP联机（WebSocket）');
    console.log('角色资料已从后端载入，身份配置：1主/2忠/4反/1内');
  }

  private registerPage(
    id: string,
    page: { render: () => HTMLElement; show: () => void; hide: () => void; onEnter?: (s: RouteState) => void }
  ): void {
    const el = page.render();
    this.appEl.appendChild(el);
    this.pages.set(id, {
      show: () => page.show(),
      hide: () => page.hide(),
      onEnter: page.onEnter ? (s: RouteState) => page.onEnter!(s) : undefined,
    });
  }

  private switchPage(state: RouteState): void {
    if (this.currentPage) {
      const current = this.pages.get(this.currentPage);
      current?.hide();
    }

    const next = this.pages.get(state.page);
    if (next) {
      next.show();
      if (next.onEnter) {
        next.onEnter(state);
      }
      this.currentPage = state.page;
    }
  }
}

// Load the published database snapshot before constructing any page or opening PVP sockets.
// A failed request remains visible and retryable; production never silently uses bundled rules.
async function bootstrap(): Promise<void> {
  const root = document.getElementById('app')!;
  const status = document.createElement('section');
  status.setAttribute('role', 'status');
  status.style.cssText = 'min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;padding:24px;color:#e8d8b0;background:#182633;text-align:center;box-sizing:border-box;';
  const message = document.createElement('p');
  message.textContent = '正在载入角色资料…';
  status.append(message);
  root.replaceChildren(status);
  try {
    installContentCatalog(await loadContentCatalog());
  } catch {
    message.textContent = '角色资料暂时无法加载，请确认游戏服务已启动后重试。';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = '重新加载';
    retry.style.cssText = 'padding:10px 24px;border:1px solid #cfb66d;border-radius:8px;color:#182633;background:#e7d7a6;cursor:pointer;font-size:16px;';
    retry.addEventListener('click', () => { void bootstrap(); }, { once: true });
    status.append(retry);
    return;
  }
  root.replaceChildren();
  const app = new App();
  app.init();
}

void bootstrap();
