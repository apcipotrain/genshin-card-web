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

test('PVE preparation asks the server and ignores late failures after leaving', async t => {
  const page = Object.create(GamePage.prototype) as any;
  page.session = new GameSession();
  page.levelId = 36;
  page.gameStarted = false;
  page.renderPVPSelectionStatus = () => {};
  const errors: string[] = [];
  page.showPVESelectionError = (reason: string) => errors.push(reason);
  let finish!: (value: any) => void;
  const send = t.mock.method(socketManager, 'emitWithAck', async () => new Promise(resolve => { finish = resolve; }));
  const pending = page.loadPVEContent(page.session);
  assert.equal(send.mock.calls[0].arguments[0], 'pve_prepare');
  assert.equal(send.mock.calls[0].arguments[1].levelId, 36);
  finish({ success: false, reason: 'locked by server' });
  await pending;
  assert.deepEqual(errors, ['locked by server']);
  const late = page.loadPVEContent(page.session);
  page.session.dispose();
  finish({ success: false, reason: 'late error' });
  await late;
  assert.deepEqual(errors, ['locked by server']);
});

test('PVE selection renders only server candidates and pins its catalog', () => {
  const original = getContentCatalog();
  const published = structuredClone(original);
  published.version = 'server-pinned-pve';
  published.chapters[0].levels[0].name = 'published level';
  const page = Object.create(GamePage.prototype) as any;
  page.mode = 'pve'; page.session = new GameSession(); page.gameStarted = false;
  page.roomId = ''; page.heroSelectEl = { hidden: true };
  let pool: string[] = [];
  page.showPVEPickStep = (candidates: string[]) => { pool = candidates; };
  try {
    const data = { matchId: 'pve-1', chapterId: 'mondstadt', levelId: 1, picked: ['jean'], pickIndex: 1,
      candidates: ['diluc', 'kaeya'], contentVersion: published.version, contentCatalog: published };
    page.handlePVESelection(data);
    assert.deepEqual(pool, data.candidates);
    assert.deepEqual(page.pvePickedHeroes, ['jean']);
    assert.equal(page.pvePickIndex, 1);
    assert.equal(page.pveLevel.name, 'published level');
    assert.equal(page.contentCatalog.version, published.version);
    page.handlePVESelection({ ...data, matchId: 'stale-match', candidates: ['furina'] });
    assert.deepEqual(pool, data.candidates, 'another match cannot replace the current draft');
  } finally { page.session.dispose(); installContentCatalog(original); }
});
