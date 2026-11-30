// Browser acceptance entry: uses the live SQL-backed catalog, no bundled data or login required.
import '../../src/ui/main.css';
import '../../src/ui/game.css';
import '../../src/ui/travel.css';
import '../../src/ui/battle-polish.css';
import '../../src/ui/battle-feedback.css';
import '../../src/ui/battle-responsive.css';
import '../../src/ui/battle-seats.css';
import '../../src/ui/battle-identity.css';
import '../../src/ui/battle-hud.css';
import { GamePage } from '../../src/ui/GamePage';
import { installContentCatalog, loadContentCatalog } from '../../src/data/heroes';

const root = document.getElementById('app')!;
const status = document.createElement('div');
status.style.cssText = 'position:fixed;bottom:4px;left:4px;z-index:9999;background:#182633;color:#fff;padding:6px 10px;border-radius:6px;font:12px sans-serif;pointer-events:none';
status.textContent = '正在从数据库加载角色与技能…';
document.body.append(status);
try {
  const catalog = installContentCatalog(await loadContentCatalog());
  status.textContent = `数据库配置：${catalog.heroes.length} 位角色 / ${catalog.heroes.reduce((n, h) => n + h.skills!.length, 0)} 个技能 · ${catalog.version.slice(0, 12)}`;
  const page = new GamePage();
  root.append(page.render());
  page.show();
  page.onEnter({ page: 'game', params: { mode: 'pve', chapterId: 'mondstadt', levelId: 1 } });
} catch (error) {
  status.textContent = `数据库目录加载失败：${error instanceof Error ? error.message : '未知错误'}`;
}
