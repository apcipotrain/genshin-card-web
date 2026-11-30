// ============================================================
// HomePage.ts — 主页面（左侧竖排导航 + PVE/PVP 入口 + 弹窗内容）
// ============================================================

import { router } from './router';
import { socketManager } from '../network/SocketManager';
import { ALL_HEROES, HeroData, getHeroById } from '../data/heroes';
import { escapeHtml } from './escapeHtml';
import { VoiceManager } from '../audio/VoiceManager';
import { cacheGet, cacheSave, syncAllSettings } from '../data/SettingsCache';
import { syncPVEStarsFromServer, getPVEStarRecords } from '../data/PVELevels';
import { uiIcon } from './icons';
import { getPVEBackground, getRandomPVPBackground, toCssImage } from './BackgroundAssets';

export class HomePage {
  private el!: HTMLElement;
  private avatarPreview: string = '';
  private currentPanel: 'account' | 'achievement' | 'compendium' | 'settings' | null = null;
  private overlay: HTMLElement | null = null;
  private disposeExperienceHelp: (() => void) | null = null;

  render(): HTMLElement {
    const container = document.createElement('div');
    container.className = 'page home-page';
    container.innerHTML = `
      <!-- ========== 左侧竖排导航 ========== -->
      <nav class="home-sidebar" aria-label="旅行菜单">
        <div class="sidebar-brand" aria-hidden="true">${uiIcon('compass')}</div>
        <button type="button" class="sidebar-item" data-panel="account">
          <span class="sidebar-icon">${uiIcon('user')}</span>
          <span class="sidebar-label">旅行档案</span>
        </button>
        <button type="button" class="sidebar-item" data-panel="achievement">
          <span class="sidebar-icon">${uiIcon('medal')}</span>
          <span class="sidebar-label">成就系统</span>
        </button>
        <button type="button" class="sidebar-item" data-panel="compendium">
          <span class="sidebar-icon">${uiIcon('book')}</span>
          <span class="sidebar-label">角色图鉴</span>
        </button>
        <button type="button" class="sidebar-item" data-panel="settings">
          <span class="sidebar-icon">${uiIcon('settings')}</span>
          <span class="sidebar-label">旅途设置</span>
        </button>
        <div class="sidebar-divider"></div>
        <button type="button" class="sidebar-item sidebar-logout" id="btn-logout">
          <span class="sidebar-icon">${uiIcon('logout')}</span>
          <span class="sidebar-label">退出账号</span>
        </button>
      </nav>

      <!-- ========== 中间主区域 ========== -->
      <div class="home-main">
        <div class="home-header">
          <div class="travel-eyebrow">GENSHIN CARD · 提瓦特旅记</div>
          <h1 class="home-title">原神杀</h1>
          <div class="home-subtitle">循风而行，赴一场新的对局。</div>
          <div class="home-status" id="home-status"></div>
        </div>
        <div class="home-modes">
          <button type="button" class="mode-card pve" id="btn-pve">
            <span class="mode-kicker">01 / PVE</span>
            <span class="mode-icon">${uiIcon('compass')}</span>
            <span class="mode-name">踏上旅途</span>
            <span class="mode-desc">选择章节，与伙伴一起闯关。</span>
            <span class="mode-link">探索章节 ${uiIcon('arrow')}</span>
          </button>
          <button type="button" class="mode-card pvp" id="btn-pvp">
            <span class="mode-kicker">02 / PVP</span>
            <span class="mode-icon">${uiIcon('swords')}</span>
            <span class="mode-name">以牌会友</span>
            <span class="mode-desc">相聚牌桌，开启八人身份对局。</span>
            <span class="mode-link">前往联机 ${uiIcon('arrow')}</span>
          </button>
        </div>
        <div class="home-location">${uiIcon('compass')} 云端大厅 · 旅途起点</div>
        <div class="home-footer" id="home-footer">v2.0 · 原神杀 · 八人军争</div>
      </div>

      <!-- ========== 弹窗遮罩（所有面板共用） ========== -->
      <div class="home-overlay" id="home-overlay"></div>
    `;

    // ---- 模式卡片 ----
    container.querySelector('#btn-pve')!.addEventListener('click', () => router.navigate('chapters'));
    container.querySelector('#btn-pvp')!.addEventListener('click', () => {
      router.navigate('match');
    });

    // ---- 侧边栏点击事件 ----
    const sidebarItems = container.querySelectorAll('.sidebar-item[data-panel]');
    sidebarItems.forEach(item => {
      item.addEventListener('click', () => {
        const panel = (item as HTMLElement).dataset.panel as 'account' | 'achievement' | 'compendium' | 'settings';
        this.openPanel(panel);
      });
    });

    // ---- 退出账号 ----
    container.querySelector('#btn-logout')!.addEventListener('click', () => {
      this.logout();
    });

    // ---- 遮罩层点击关闭 ----
    this.overlay = container.querySelector('#home-overlay');
    this.overlay!.addEventListener('click', () => {
      this.closePanel();
    });
    this.overlay!.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') this.closePanel();
      if (event.key !== 'Tab') return;
      const focusable = Array.from(this.overlay!.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not([type="file"]), select, [tabindex="0"]'
      )).filter(el => el.getClientRects().length > 0);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault(); last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first?.focus();
      }
    });

    this.el = container;
    return container;
  }

  // ==================== 弹窗系统 ====================

  private openPanel(panel: 'account' | 'achievement' | 'compendium' | 'settings'): void {
    this.disposeExperienceHelp?.();
    this.currentPanel = panel;

    // 高亮侧边栏
    this.el.querySelectorAll('.sidebar-item[data-panel]').forEach(item => {
      item.classList.toggle('active', (item as HTMLElement).dataset.panel === panel);
    });

    // 生成内容
    const overlay = this.overlay!;
    overlay.innerHTML = this.renderPanelContent(panel);
    overlay.classList.add('active');

    // 绑定内容中的事件
    this.bindPanelEvents(panel);
    const dialog = overlay.querySelector<HTMLElement>('.panel-modal');
    dialog?.setAttribute('role', 'dialog');
    dialog?.setAttribute('aria-modal', 'true');
    dialog?.setAttribute('aria-label', dialog.querySelector('h2')?.textContent || '旅行面板');
    const close = overlay.querySelector<HTMLButtonElement>('#panel-close');
    close?.setAttribute('aria-label', '关闭面板');
    close?.focus();
  }

  private closePanel(): void {
    this.disposeExperienceHelp?.();
    const previousPanel = this.currentPanel;
    this.currentPanel = null;
    this.el.querySelectorAll('.sidebar-item[data-panel]').forEach(item => item.classList.remove('active'));
    const overlay = this.overlay!;
    overlay.classList.remove('active');
    overlay.innerHTML = '';
    if (previousPanel && this.el.classList.contains('active')) {
      this.el.querySelector<HTMLElement>(`[data-panel="${previousPanel}"]`)?.focus();
    }
  }

  /** 生成各面板的 HTML */
  private renderPanelContent(panel: 'account' | 'achievement' | 'compendium' | 'settings'): string {
    const acc = socketManager.account;

    const pdata = (this as any)._profileData;
    const lvl = pdata?.level ?? acc?.level ?? 1;
    // 经验进度：优先 pdata.progress → acc 上的计算值 → 兜底
    const currentExp = pdata?.progress?.currentExp ?? acc?.currentLevelExp ?? 0;
    const nextExp = pdata?.progress?.nextExp ?? acc?.nextLevelExp ?? 100;
    const expPct = nextExp > 0 ? Math.max(0, Math.min(100, Math.round((currentExp / nextExp) * 100))) : 100;

    if (panel === 'account') {
      const stats = (acc as any)?.stats || { totalGames: 0, totalWins: 0, monarch: { games: 0, wins: 0 }, minister: { games: 0, wins: 0 }, rebel: { games: 0, wins: 0 }, traitor: { games: 0, wins: 0 } };
      const winRate = stats.totalGames > 0 ? Math.round((stats.totalWins / stats.totalGames) * 100) : 0;
      const roleRate = (r: string) => {
        const d = stats[r];
        if (!d || d.games === 0) return '0%';
        return Math.round((d.wins / d.games) * 100) + '%';
      };
      const statsHtml = `
        <div class="account-stats-section">
          <div class="stats-title">🏆 PVP 战绩</div>
          <div class="stats-summary">
            <span>总对局：${stats.totalGames}场</span>
            <span>总胜场：${stats.totalWins}场</span>
            <span>胜率：<b style="color:${stats.totalGames > 0 && winRate >= 50 ? 'var(--accent-green)' : stats.totalGames > 0 ? 'var(--accent-red)' : 'var(--text-dim)'}">${winRate}%</b></span>
          </div>
          <div class="stats-roles">
            <div class="stats-role"><span class="role-tag monarch">主公</span><span>${roleRate('monarch')}</span></div>
            <div class="stats-role"><span class="role-tag minister">忠臣</span><span>${roleRate('minister')}</span></div>
            <div class="stats-role"><span class="role-tag rebel">反贼</span><span>${roleRate('rebel')}</span></div>
            <div class="stats-role"><span class="role-tag traitor">内奸</span><span>${roleRate('traitor')}</span></div>
          </div>
        </div>`;
      // PVE 星数汇总
      let pveStarsHtml = '';
      try {
        const starsRecord = getPVEStarRecords();
        const totalStars = Object.values(starsRecord).reduce((s, v) => s + (v as number), 0);
        if (totalStars > 0) {
          pveStarsHtml = `<div class="account-stats-section"><div class="stats-title">⭐ PVE 闯关</div><div class="stats-summary"><span>累计星数：${totalStars} ⭐</span></div></div>`;
        }
      } catch {}
      return `
        <div class="panel-modal account-modal" onclick="event.stopPropagation()">
          <div class="panel-modal-header">
            <div><div class="travel-eyebrow">TRAVELER'S PROFILE</div><h2>旅行档案</h2></div>
            <button class="panel-close-btn" id="panel-close">✕</button>
          </div>
          <div class="panel-modal-body">
            <div class="account-layout">
              <div class="account-avatar-section">
                <div class="account-emblem" aria-hidden="true">${uiIcon('compass')}</div>
                <button type="button" class="avatar-wrapper" id="avatar-wrapper" title="点击上传头像" aria-label="上传头像">
                  <img class="avatar-img" id="avatar-img" src="${acc?.avatar || ''}" alt="头像" style="${acc?.avatar ? 'display:block' : 'display:none'}" />
                  <span class="avatar-placeholder" id="avatar-placeholder" style="${acc?.avatar ? 'display:none' : 'display:flex'}">${uiIcon('user')}<span>上传头像</span></span>
                </button>
                <input type="file" id="avatar-file-input" accept="image/*" style="display:none" />
                <div class="account-level-badge">Lv.${lvl}</div>
                <div class="account-traveler-label">冒险等阶</div>
              </div>
              <div class="account-info-section">
                <div class="account-field">
                  <span class="field-label">用户名</span>
                  <span class="field-value" id="acc-username">${acc?.name || '—'}</span>
                </div>
                <div class="account-field">
                  <label class="field-label" for="acc-nickname">游戏昵称</label>
                  <input class="field-input" id="acc-nickname" placeholder="输入昵称..." maxlength="12" value="${acc?.nickname || acc?.name || ''}" />
                </div>
                <div class="account-exp-bar">
                  <div class="account-exp-heading">
                    <span>冒险经验</span>
                    <strong>${lvl < 60 ? `${currentExp} / ${nextExp}` : '已满级 Lv.60'}</strong>
                    <button type="button" class="account-exp-help-button" aria-label="经验规则" aria-controls="account-exp-rules" aria-expanded="false">?</button>
                  </div>
                  ${lvl < 60 ? `<div class="exp-bar-track" role="progressbar" aria-label="当前等级经验" aria-valuemin="0" aria-valuenow="${Math.max(0, Math.min(currentExp, nextExp))}" aria-valuemax="${Math.max(1, nextExp)}"><div class="exp-bar-fill" style="width:${expPct}%"></div></div>` : ''}
                  <section class="account-exp-rules" id="account-exp-rules" aria-labelledby="account-exp-rules-title" tabindex="0" popover="manual" hidden>
                    <h3 id="account-exp-rules-title">经验规则</h3>
                    <p>Lv.1–55 升一级需要当前等级 × 100 经验，Lv.56–59 需要当前等级 × 1,000 经验，Lv.60 封顶。</p>
                    <p><b>PVE 闯关</b> 正常结算获得 20 经验，关卡星级单独统计。</p>
                    <table aria-label="PVP 基础经验与击杀加减">
                      <thead><tr><th scope="col">身份</th><th scope="col">胜利基础</th><th scope="col">击杀加减</th></tr></thead>
                      <tbody>
                        <tr><th scope="row">主公</th><td>75</td><td>反贼 +3、内奸 +2、忠臣 −5</td></tr>
                        <tr><th scope="row">忠臣</th><td>50</td><td>反贼 +3、内奸 +2、主公 −5</td></tr>
                        <tr><th scope="row">反贼</th><td>40</td><td>忠臣 +3、内奸 +3、主公 +5</td></tr>
                        <tr><th scope="row">内奸</th><td>100</td><td>每击杀一人 +3</td></tr>
                      </tbody>
                    </table>
                    <p class="account-exp-rules-note">PVP 失败基础经验为 20。主公、忠臣和反贼对同一身份的击杀加减只计一次。逃跑不获经验。</p>
                  </section>
                </div>
                ${statsHtml}
                ${pveStarsHtml}
                <div class="account-field-hint">头像和昵称在PVP等待界面显示</div>
                <button class="btn btn-gold btn-sm" id="btn-save-profile">保存资料</button>
                <span class="profile-msg" id="profile-msg"></span>
              </div>
            </div>
          </div>
        </div>`;
    }

    if (panel === 'achievement') {
      return `
        <div class="panel-modal" onclick="event.stopPropagation()">
          <div class="panel-modal-header">
            <h2>🏅 成就系统</h2>
            <button class="panel-close-btn" id="panel-close">✕</button>
          </div>
          <div class="panel-modal-body">
            <div class="panel-placeholder">
              <div class="placeholder-icon">🏅</div>
              <div>成就系统开发中，敬请期待…</div>
            </div>
          </div>
        </div>`;
    }

    if (panel === 'compendium') {
      return this.renderCompendiumContent();
    }

    // settings
    const voiceMgr = VoiceManager.getInstance();
    const bgmEnabled = cacheGet('bgmEnabled', true); // 默认开
    const bgmVol = cacheGet('bgmVolume', 30);
    const voiceEnabled = voiceMgr.isEnabled;
    const voiceVol = Math.round(voiceMgr.getVolume() * 100);
    return `
      <div class="panel-modal" onclick="event.stopPropagation()">
        <div class="panel-modal-header">
          <h2>⚙️ 设 置</h2>
          <button class="panel-close-btn" id="panel-close">✕</button>
        </div>
        <div class="panel-modal-body">
          <div class="home-settings-section">
            <div class="home-settings-group-title">🔊 音频</div>
            <div class="home-settings-row">
              <span>背景音乐</span>
              <div class="toggle-switch ${bgmEnabled ? 'on' : ''}" id="home-bgm-toggle"></div>
            </div>
            <div class="home-settings-row">
              <span>音乐音量</span>
              <input type="range" min="0" max="100" value="${bgmVol}" class="home-slider" id="home-bgm-volume" />
              <span id="home-bgm-volume-label">${bgmVol}%</span>
            </div>
            <div class="home-settings-row">
              <span>角色语音</span>
              <div class="toggle-switch ${voiceEnabled ? 'on' : ''}" id="home-voice-toggle"></div>
            </div>
            <div class="home-settings-row">
              <span>语音音量</span>
              <input type="range" min="0" max="100" value="${voiceVol}" class="home-slider" id="home-voice-volume" />
              <span id="home-voice-volume-label">${voiceVol}%</span>
            </div>
          </div>
          <div class="home-settings-section">
            <div class="home-settings-group-title">🎮 游戏</div>
            <div class="home-settings-row">
              <span>AI出牌时间</span>
              <select class="settings-select" id="home-ai-delay">
                <option value="300">0.3秒（极速）</option>
                <option value="500">0.5秒（高速）</option>
                <option value="800">0.8秒（快速）</option>
                <option value="1200">1.2秒（中等）</option>
                <option value="1600" selected>1.6秒（推荐）</option>
                <option value="2000">2.0秒（慢速）</option>
                <option value="2500">2.5秒（较慢）</option>
                <option value="3000">3.0秒（悠闲）</option>
                <option value="5000">5.0秒（极慢）</option>
              </select>
            </div>
          </div>
        </div>
      </div>`;
  }

  /** 为面板内容绑定交互事件 */
  private bindPanelEvents(panel: 'account' | 'achievement' | 'compendium' | 'settings'): void {
    const overlay = this.overlay!;

    // 关闭按钮
    overlay.querySelector('#panel-close')?.addEventListener('click', () => this.closePanel());

    if (panel === 'account') {
      this.bindAccountEvents();
    }
    if (panel === 'compendium') {
      this.bindCompendiumEvents();
    }
    if (panel === 'settings') {
      this.bindHomeSettingsEvents();
    }
  }

  private bindAccountEvents(): void {
    const overlay = this.overlay!;
    this.bindExperienceHelp();

    // 头像上传
    const avatarWrapper = overlay.querySelector('#avatar-wrapper')!;
    const avatarImg = overlay.querySelector('#avatar-img') as HTMLImageElement;
    const avatarPlaceholder = overlay.querySelector('#avatar-placeholder') as HTMLElement;
    const fileInput = overlay.querySelector('#avatar-file-input') as HTMLInputElement;

    avatarWrapper.addEventListener('click', () => fileInput.click());

    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      if (!file.type.startsWith('image/')) {
        this.showProfileMsg('请选择图片文件', true);
        return;
      }
      this.cropToSquare(file).then(base64 => {
        this.avatarPreview = base64;
        avatarImg.src = base64;
        avatarImg.style.display = 'block';
        avatarPlaceholder.style.display = 'none';
      }).catch(() => {
        this.showProfileMsg('图片处理失败', true);
      });
    });

    // 保存资料
    overlay.querySelector('#btn-save-profile')!.addEventListener('click', () => {
      if (!socketManager.isConnected) {
        this.showProfileMsg('未连接服务器', true);
        return;
      }
      const nicknameInput = overlay.querySelector('#acc-nickname') as HTMLInputElement;
      const nickname = nicknameInput.value.trim();
      if (!nickname) {
        this.showProfileMsg('昵称不能为空', true);
        return;
      }

      const data: { nickname: string; avatar?: string } = { nickname };
      if (this.avatarPreview) {
        data.avatar = this.avatarPreview;
      }

      // 监听保存结果（一次性），同时处理成功和错误
      let resolved = false;
      const clean = () => { if (!resolved) { resolved = true; unsubSuccess(); unsubError(); } };
      const unsubSuccess = socketManager.on('profile_updated', (resp: any) => {
        if (resp?.account) {
          socketManager.setAccount(resp.account);
          this.showProfileMsg('保存成功！', false);
          // 刷新主界面状态
          const usernameEl = overlay.querySelector('#acc-username') as HTMLElement;
          if (usernameEl) usernameEl.textContent = resp.account.name;
          setTimeout(() => this.showProfileMsg('', false), 2000);
        }
        clean();
      });
      const unsubError = socketManager.on('error_msg', (resp: any) => {
        this.showProfileMsg(resp?.reason || '保存失败', true);
        clean();
      });
      // 8 秒超时保护
      setTimeout(() => { if (!resolved) { this.showProfileMsg('保存超时，请重试', true); clean(); } }, 8000);

      socketManager.emit('update_profile', data);
      this.showProfileMsg('保存中...', false);
    });
  }

  private bindExperienceHelp(): void {
    const modal = this.overlay!.querySelector<HTMLElement>('.account-modal')!;
    const body = modal.querySelector<HTMLElement>('.panel-modal-body')!;
    const experience = modal.querySelector<HTMLElement>('.account-exp-bar')!;
    const trigger = experience.querySelector<HTMLButtonElement>('.account-exp-help-button')!;
    const rules = experience.querySelector<HTMLElement>('.account-exp-rules')!;
    const usePopover = typeof rules.showPopover === 'function';
    if (!usePopover) rules.removeAttribute('popover');

    let pinned = false;
    const events = new AbortController();
    const positionRules = () => {
      if (rules.hidden || !usePopover) return;
      const anchor = trigger.getBoundingClientRect();
      const viewportWidth = document.documentElement.clientWidth;
      const viewportHeight = window.innerHeight;
      const inset = 12;
      const bodyBounds = body.getBoundingClientRect();
      if (anchor.bottom <= bodyBounds.top || anchor.top >= bodyBounds.bottom) {
        close();
        return;
      }
      const below = viewportHeight - anchor.bottom - inset;
      const above = anchor.top - inset;
      const placeAbove = rules.scrollHeight + 2 > below && above > below;

      rules.style.maxHeight = `${Math.max(0, placeAbove ? above : below)}px`;
      const left = Math.max(inset, Math.min(anchor.right - rules.offsetWidth, viewportWidth - rules.offsetWidth - inset));
      const top = placeAbove ? anchor.top - rules.offsetHeight : anchor.bottom;
      rules.style.left = `${left}px`;
      rules.style.top = `${top}px`;
    };
    const setOpen = (open: boolean) => {
      if (open === !rules.hidden) return;
      if (!open && usePopover) rules.hidePopover();
      rules.hidden = !open;
      trigger.setAttribute('aria-expanded', String(open));
      if (open && usePopover) {
        rules.showPopover();
        positionRules();
      }
    };
    const close = () => {
      pinned = false;
      setOpen(false);
    };

    trigger.addEventListener('pointerenter', event => {
      if (event.pointerType === 'mouse') setOpen(true);
    });
    experience.addEventListener('pointerleave', () => {
      if (!pinned && !experience.querySelector(':focus-visible')) close();
    });
    trigger.addEventListener('focus', () => {
      if (trigger.matches(':focus-visible')) setOpen(true);
    });
    experience.addEventListener('focusout', event => {
      if (!experience.contains(event.relatedTarget as Node | null)) close();
    });
    trigger.addEventListener('click', () => {
      pinned = !pinned;
      setOpen(pinned);
    });
    modal.addEventListener('click', event => {
      if (!experience.contains(event.target as Node)) close();
    });
    modal.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || rules.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      if (rules.contains(document.activeElement)) trigger.focus({ preventScroll: true });
      close();
    });
    if (usePopover) {
      body.addEventListener('scroll', positionRules, { passive: true, signal: events.signal });
      window.addEventListener('resize', positionRules, { signal: events.signal });
    }
    this.disposeExperienceHelp = () => {
      events.abort();
      close();
      this.disposeExperienceHelp = null;
    };
  }

  // ==================== 图鉴系统 ====================

  /** 构建按国家分组的英雄列表：神在前，然后首字母排序 */
  private buildCompendiumHeroes(): Map<string, HeroData[]> {
    const groups = new Map<string, HeroData[]>();
    const regionOrder = ['蒙德', '璃月', '稻妻', '须弥', '枫丹', '纳塔', '挪德卡莱'];

    for (const region of regionOrder) {
      const heroesOfRegion = ALL_HEROES.filter(h => h.region === region);
      if (heroesOfRegion.length === 0) continue;
      // 排序：神在前，非神按name首字母（中文拼音）
      const gods = heroesOfRegion.filter(h => h.isGod).sort((a, b) => a.name.localeCompare(b.name, 'zh'));
      const nonGods = heroesOfRegion.filter(h => !h.isGod).sort((a, b) => a.name.localeCompare(b.name, 'zh'));
      groups.set(region, [...gods, ...nonGods]);
    }
    return groups;
  }

  renderCompendiumContent(): string {
    const groups = this.buildCompendiumHeroes();
    const totalHeroes = ALL_HEROES.length;
    let html = `<div class="panel-modal panel-compendium" onclick="event.stopPropagation()">
      <div class="panel-modal-header">
        <h2>📖 神将图鉴 <span style="font-size:14px;color:var(--text-dim);font-weight:400;">（共${totalHeroes}位角色）</span></h2>
        <button class="panel-close-btn" id="panel-close">✕</button>
      </div>
      <div class="panel-modal-body compendium-body">`;

    for (const [region, heroes] of groups) {
      const regionEmoji: Record<string, string> = {
        '蒙德': '🕊️', '璃月': '🏮', '稻妻': '⛩️', '须弥': '🌿',
        '枫丹': '⚖️', '纳塔': '🔥', '挪德卡莱': '❄️'
      };
      html += `<div class="compendium-region">
        <div class="compendium-region-header">${regionEmoji[region] || '📍'} ${escapeHtml(region)}（${heroes.length}人）</div>
        <div class="compendium-hero-grid">`;

      for (const hero of heroes) {
        const imgSrc = `Resources/Characters/${hero.name}.png`;
        const godBadge = hero.isGod ? '<span class="hero-god-badge">★神</span>' : '';
        const elemClass = `card-${(hero.element || '无')}`;
        html += `<div class="compendium-hero-card ${escapeHtml(elemClass)}" data-hero-id="${escapeHtml(hero.id)}">
          <div class="compendium-hero-img">
            <img src="${escapeHtml(imgSrc)}" alt="${escapeHtml(hero.name)}" loading="lazy"
                 onerror="this.style.display='none';this.parentElement.querySelector('.hero-fb').style.display='flex';">
            <div class="hero-fb" style="display:none;">${escapeHtml(hero.name.charAt(0))}</div>
          </div>
          <div class="compendium-hero-name">${godBadge}${escapeHtml(hero.name)}</div>
          <div class="compendium-hero-title">${escapeHtml(hero.title)}</div>
          <div class="compendium-hero-meta">${escapeHtml(hero.element)} · ${hero.maxHp}血</div>
        </div>`;
      }

      html += `</div></div>`;
    }

    html += `</div></div>`;
    return html;
  }

  private bindCompendiumEvents(): void {
    const overlay = this.overlay!;
    overlay.querySelector('#panel-close')?.addEventListener('click', () => this.closePanel());

    // 点击英雄卡片显示详细信息
    const heroCards = overlay.querySelectorAll('.compendium-hero-card');
    heroCards.forEach(card => {
      card.addEventListener('click', () => {
        const heroId = (card as HTMLElement).dataset.heroId!;
        this.showCompendiumHeroDetail(heroId);
      });
    });
  }

  /** 显示英雄详细资料弹窗 */
  private showCompendiumHeroDetail(heroId: string): void {
    const hero = getHeroById(heroId);
    if (!hero) return;

    const imgSrc = `Resources/Characters/${hero.name}.png`;
    const godBadge = hero.isGod ? ' <span style="color:var(--gold);">★神</span>' : '';
    const roleClass = ['输出', '防御', '爆发', '控制', '辅助', '娱乐'].includes(hero.role) ? `role-${hero.role}` : '';
    const roleTag = hero.role
      ? ` <span class="hero-role-tag ${roleClass}">${escapeHtml(hero.role)}</span>` : '';
    const skillsHtml = hero.skills
      ? hero.skills.map(s => `<div class="compendium-skill"><strong>${escapeHtml(s.name)}</strong>：${escapeHtml(s.desc)}</div>`).join('')
      : '<div class="compendium-skill">暂无技能描述</div>';

    const detailOverlay = document.createElement('div');
    detailOverlay.className = 'game-modal-overlay compendium-detail-overlay';
    detailOverlay.id = 'compendium-detail-overlay';
    detailOverlay.innerHTML = `
      <div class="hero-info-popup compendium-detail-popup" onclick="event.stopPropagation()">
        <button class="hero-info-close" id="compendium-detail-close">✕</button>
        <div class="hero-info-layout">
          <div class="hero-info-img">
            <img src="${escapeHtml(imgSrc)}" alt="${escapeHtml(hero.name)}"
                 onerror="this.style.display='none';this.parentElement.querySelector('.char-fallback').style.display='flex';">
            <div class="char-fallback" style="display:none;width:100%;height:100%;">${escapeHtml(hero.name.charAt(0))}</div>
          </div>
          <div class="hero-info-detail">
            <h2>${escapeHtml(hero.name)}${godBadge}${roleTag}</h2>
            <div class="hero-info-subtitle">${escapeHtml(hero.title)} · ${escapeHtml(hero.region)} · ${escapeHtml(hero.element)} · ${hero.gender === 'male' ? '♂男' : '♀女'}</div>
            <div class="hero-info-meta">
              <span class="hero-info-tag">❤ 体力上限${hero.maxHp}</span>
            </div>
            <div class="hero-info-skills-title">技能</div>
            <div class="hero-info-skills">${skillsHtml}</div>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(detailOverlay);

    detailOverlay.querySelector('#compendium-detail-close')!.addEventListener('click', () => detailOverlay.remove());
    detailOverlay.addEventListener('click', e => { if (e.target === detailOverlay) detailOverlay.remove(); });
  }

  // ==================== 主页设置事件 ====================

  private bindHomeSettingsEvents(): void {
    const overlay = this.overlay!;
    const voiceMgr = VoiceManager.getInstance();

    // 背景音乐开关
    overlay.querySelector('#home-bgm-toggle')?.addEventListener('click', (e) => {
      const toggle = e.currentTarget as HTMLElement;
      const isOn = !toggle.classList.contains('on');
      toggle.classList.toggle('on', isOn);
      cacheSave('bgmEnabled', isOn, (d) => socketManager.emit('save_settings', d));
    });
    // 背景音乐音量
    const bgmSlider = overlay.querySelector('#home-bgm-volume') as HTMLInputElement;
    const bgmLabel = overlay.querySelector('#home-bgm-volume-label') as HTMLElement;
    if (bgmSlider) {
      bgmSlider.addEventListener('input', () => {
        const vol = parseInt(bgmSlider.value);
        bgmLabel.textContent = vol + '%';
        cacheSave('bgmVolume', vol, (d) => socketManager.emit('save_settings', d));
      });
    }
    // 角色语音开关
    overlay.querySelector('#home-voice-toggle')?.addEventListener('click', (e) => {
      const toggle = e.currentTarget as HTMLElement;
      const isOn = !toggle.classList.contains('on');
      toggle.classList.toggle('on', isOn);
      voiceMgr.setEnabled(isOn);
    });
    // 语音音量
    const voiceSlider = overlay.querySelector('#home-voice-volume') as HTMLInputElement;
    const voiceLabel = overlay.querySelector('#home-voice-volume-label') as HTMLElement;
    if (voiceSlider) {
      voiceSlider.addEventListener('input', () => {
        const vol = parseInt(voiceSlider.value) / 100;
        voiceMgr.setVolume(vol);
        voiceLabel.textContent = Math.round(vol * 100) + '%';
      });
    }
    // AI出牌时间
    const aiDelaySelect = overlay.querySelector('#home-ai-delay') as HTMLSelectElement;
    if (aiDelaySelect) {
      aiDelaySelect.value = String(cacheGet('aiDelay', 1600));
      aiDelaySelect.addEventListener('change', () => {
        cacheSave('aiDelay', parseInt(aiDelaySelect.value), (d) => socketManager.emit('save_settings', d));
      });
    }
  }

  // ==================== 退出登录 ====================

  private logout(): void {
    this.closePanel();
    // 通知服务端下线
    socketManager.emit('logout');
    // 清除本地凭证
    socketManager.setToken(null);
    socketManager.setAccount(null);
    router.navigate('login');
  }

  // ==================== 生命周期 ====================

  private _profileDataUnsub: (() => void) | null = null;

  show(): void {
    this.el.style.setProperty('--pve-mode-background', toCssImage(getPVEBackground('mondstadt', '蒙德')));
    this.el.style.setProperty('--pvp-mode-background', toCssImage(getRandomPVPBackground()));
    this.el.classList.add('active');
    // 清理旧的监听
    if (this._profileDataUnsub) { this._profileDataUnsub(); this._profileDataUnsub = null; }
    // 拉取等级数据
    if (socketManager.isConnected) {
      socketManager.emit('get_profile');
      this._profileDataUnsub = socketManager.on('profile_data', (data: any) => {
        (this as any)._profileData = data;
        // 同步 PVE 星级到内存
        if (data?.account?.pveStars) syncPVEStarsFromServer(data.account.pveStars);
        // 同步用户偏好设置到内存
        if (data?.account?.settings) syncAllSettings(data.account.settings);
        // 同步到 socketManager.account，确保 currentLevelExp/nextLevelExp 随时可用
        if (data?.account && socketManager.account) {
          socketManager.setAccount({
            ...socketManager.account,
            ...data.account,
            level: data.level ?? data.account.level,
            exp: data.exp ?? data.account.exp,
            currentLevelExp: data.progress?.currentExp,
            nextLevelExp: data.progress?.nextExp,
          });
        }
        this.refreshUI();
      });
    }
    this.refreshUI();
  }

  hide(): void {
    this.el.classList.remove('active');
    this.closePanel();
  }

  /** 刷新主界面状态 */
  private refreshUI(): void {
    const statusEl = this.el.querySelector('#home-status') as HTMLElement;
    const footerEl = this.el.querySelector('#home-footer') as HTMLElement;

    const acc = socketManager.account;
    const pdata = (this as any)._profileData;
    const lvl = pdata?.level ?? acc?.level ?? 1;

    if (acc) {
      statusEl.innerHTML = `已登录: ${acc.nickname || acc.name} <span style="color:var(--gold);">[Lv.${lvl}]</span>`;
    } else {
      statusEl.textContent = '';
    }

    if (socketManager.isConnected) {
      footerEl.textContent = 'v2.0 · 原神杀 · 八人军争 · 已连接服务器';
    } else {
      footerEl.textContent = 'v2.0 · 原神杀 · 八人军争 · 连接中...';
    }
  }

  private showProfileMsg(msg: string, isError: boolean): void {
    const el = this.overlay?.querySelector('#profile-msg') as HTMLElement;
    if (el) {
      el.textContent = msg;
      el.style.color = isError ? 'var(--accent-red)' : 'var(--accent-green)';
    }
  }

  /** 裁剪图片为正方形（居中裁剪 + 缩放至128x128） */
  private cropToSquare(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const size = Math.min(img.width, img.height);
          const sx = (img.width - size) / 2;
          const sy = (img.height - size) / 2;

          const canvas = document.createElement('canvas');
          canvas.width = 128;
          canvas.height = 128;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(img, sx, sy, size, size, 0, 0, 128, 128);
          resolve(canvas.toDataURL('image/jpeg', 0.85));
        };
        img.onerror = reject;
        img.src = reader.result as string;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }
}
