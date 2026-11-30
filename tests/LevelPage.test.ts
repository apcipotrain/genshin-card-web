import test from 'node:test';
import assert from 'node:assert/strict';
import { ChaptersPage } from '../src/ui/ChaptersPage';
import { GamePage } from '../src/ui/GamePage';
import { GameSession } from '../src/core/GameSession';
import { Faction } from '../src/core/types';
import { getContentCatalog, installContentCatalog, validateContentCatalog } from '../src/data/heroes';
import { getLevelById } from '../src/data/PVELevels';
import { socketManager } from '../src/network/SocketManager';

test('chapter rendering escapes database text and displays the published unlock threshold', () => {
  const input = structuredClone(getContentCatalog());
  input.chapters[0].name = '<img src=x onerror=bad()>';
  input.chapters[0].desc = '<script>bad()</script>';
  input.chapters[0].levels[0].name = '<svg onload=bad()>';
  input.chapters[0].levels[0].description = '<b>关卡说明</b>';
  input.chapters[1].requiredStars = 7;
  const catalog = validateContentCatalog(input);
  const page = new ChaptersPage() as any;
  page.contentCatalog = catalog;
  page.currentIndex = 0;
  page.playerLevelEl = {};
  page.chapterButtons = catalog.chapters.map(() => ({ dataset: {}, setAttribute() {}, removeAttribute() {}, querySelector: () => ({}) }));
  page.detailEl = { style: { setProperty() {} }, innerHTML: '', querySelectorAll: () => [] };
  page.refresh();
  const html = page.detailEl.innerHTML;
  assert.ok(html.includes('&lt;script&gt;bad()&lt;/script&gt;'));
  assert.ok(html.includes('&lt;svg onload=bad()&gt;'));
  assert.ok(html.includes('&lt;b&gt;关卡说明&lt;/b&gt;'));
  assert.ok(!html.includes('<script>'));
  page.currentIndex = 1;
  const locked = page.renderChapterAvailability(catalog.chapters[1], 1, false);
  assert.ok(locked.includes('累计获得 7 星'));
  assert.ok(!locked.includes('累计获得 20 星'));
});

test('late chapter loads after leaving the page cannot replace the current catalog', async t => {
  const original = getContentCatalog();
  const newer = structuredClone(original);
  newer.version = 'new-level-page-version';
  newer.chapters[0].levels[0].name = '发布后的新关卡名称';
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => ({ append() {}, addEventListener() {} }) } });
  let finish!: (response: Response) => void;
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Promise<Response>(resolve => { finish = resolve; }));
  const page = new ChaptersPage() as any;
  let active = true;
  let renders = 0;
  page.contentCatalog = original;
  page.el = { classList: { contains: () => active, remove: () => { active = false; } } };
  page.detailEl = { replaceChildren() {} };
  page.chapterButtons = [];
  page.buildChapterNavigation = () => {};
  page.refresh = () => { renders++; };
  try {
    const pending = page.loadCatalog();
    page.hide();
    finish(Response.json(newer));
    await pending;
    assert.equal(getContentCatalog(), original);
    assert.equal(page.catalogReady, false);
    assert.equal(renders, 0);
    active = true;
    fetchMock.mock.mockImplementation(async () => Response.json(newer));
    await page.loadCatalog();
    assert.equal(page.contentCatalog.version, newer.version);
    assert.equal(page.contentCatalog.chapters[0].levels[0].name, newer.chapters[0].levels[0].name);
    assert.equal(page.catalogReady, true);
    assert.equal(renders, 1);
  } finally {
    installContentCatalog(original);
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('database enemy seat IDs resolve to the enemy when the ally uses the same hero', async () => {
  const page = Object.create(GamePage.prototype) as any;
  page.session = new GameSession();
  page.gameStarted = false;
  page.pveLevel = getLevelById(16);
  page.humanPlayerIdx = 0;
  page.players = ['keqing', 'jean', 'yae', 'ganyu', 'keqing', 'zibai'].map((heroId, id) => ({
    id, heroId, faction: id < 3 ? Faction.Ally : Faction.Enemy,
  }));
  page.addLog = () => {};
  page.startTimer = () => {};
  page.stopTimer = () => {};
  page.deck = { drawPileCount: 160 };
  page.deckCountEl = {};
  let actual: number[] = [];
  page.flowController = { startGame: async (_self: number, order: number[]) => { actual = order; } };
  await page.startGame();
  assert.deepEqual(actual, [5, 0, 1, 2, 3, 4]);
  assert.equal(new Set(actual).size, 6);
  page.session.dispose();
});

test('PVE entry loads newly published levels before selection and rejects stale chapter routes or locked levels', async t => {
  const original = getContentCatalog();
  const account = socketManager.account;
  const newer = structuredClone(original);
  newer.version = 'published-new-level';
  newer.chapters[0].levels.push({
    ...structuredClone(newer.chapters[0].levels[0]), id: 36, name: '数据库新增关卡',
    enemyCount: 2, enemyHeroes: ['kaeya', 'diluc'], bannedHeroes: ['kaeya', 'diluc'],
    turnOrder: ['diluc', 'main', 'ally1', 'ally2', 'kaeya'],
  });
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const makeElement = () => ({ children: [] as any[], textContent: '', append(...items: any[]) { this.children.push(...items); }, addEventListener() {} });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: makeElement } });
  t.mock.method(globalThis, 'fetch', async () => Response.json(newer));
  const page = Object.create(GamePage.prototype) as any;
  page.session = new GameSession();
  page.heroSelectEl = { hidden: true, replaceChildren() {}, append() {} };
  page.contentCatalog = original;
  page.chapterId = 'mondstadt';
  page.levelId = 36;
  let selections = 0;
  page.showPVEHeroSelect = () => { selections++; };
  try {
    socketManager.setAccount(null); // Default level 1 can enter the first chapter.
    await page.loadPVEContent(page.session);
    assert.equal(selections, 1);
    assert.equal(page.pveLevel.id, 36);
    assert.equal(page.pveLevel.enemyCount, 2);
    assert.deepEqual(page.pveLevel.turnOrder, newer.chapters[0].levels.at(-1)!.turnOrder);
    assert.equal(page.contentCatalog.version, newer.version);

    page.chapterId = 'liyue'; // A stale route may not assign a level to another chapter.
    await page.loadPVEContent(page.session);
    assert.equal(selections, 1);
    page.levelId = 9; // The current account does not meet Liyue's unlock conditions.
    await page.loadPVEContent(page.session);
    assert.equal(selections, 1);

    page.session.dispose();
    const reset = installContentCatalog(original);
    await page.loadPVEContent(page.session);
    assert.equal(getContentCatalog(), reset, 'responses for an ended match cannot install a new catalog');
    assert.equal(selections, 1);
  } finally {
    page.session.dispose();
    socketManager.setAccount(account);
    installContentCatalog(original);
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});
