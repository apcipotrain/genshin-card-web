import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getContentCatalog, installContentCatalog, validateContentCatalog, getHeroById, type ContentCatalog,
} from '../src/data/heroes';
import {
  CHAPTERS, getChapterById, getChapterForLevel, getLevelById, getChapterStars, getPVEStarRecords,
  getCandidateHeroes, getCandidatePool, getTotalPlayers, isChapterUnlocked,
} from '../src/data/PVELevels';

const baseline = getContentCatalog();
const draft = () => structuredClone(baseline);
const levels = (catalog: ContentCatalog) => catalog.chapters.flatMap(chapter => chapter.levels);

test('database seed retains all nine chapters and 35 original numbered stages', () => {
  assert.equal(baseline.schemaVersion, 3);
  assert.deepEqual(baseline.chapters.map(chapter => chapter.id), [
    'mondstadt', 'liyue', 'inazuma', 'sumeru', 'fontaine', 'natlan', 'nodkrai', 'snezhnaya', 'spiralabyss',
  ]);
  assert.deepEqual(baseline.chapters.map(chapter => chapter.levels.length), [8, 12, 15, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(baseline.chapters.map(chapter => chapter.requiredLevel), [1, 4, 7, 10, 13, 16, 21, 26, 31]);
  assert.deepEqual(baseline.chapters.map(chapter => chapter.requiredStars), [0, 20, 20, 20, 20, 20, 20, 20, 20]);
  assert.deepEqual(baseline.chapters.map(chapter => chapter.placeholder), [false, false, false, true, true, true, true, true, true]);
  assert.deepEqual(levels(baseline).map(level => level.id), Array.from({ length: 35 }, (_, index) => index + 1));
  for (const chapter of baseline.chapters) {
    assert.equal(typeof chapter.desc, 'string');
    assert.equal(typeof chapter.cssClass, 'string');
    for (const level of chapter.levels) assert.equal(typeof level.description, 'string');
  }
});

test('every stage has a complete seat order and only references heroes in its own catalog', () => {
  for (const level of levels(baseline)) {
    assert.equal(level.enemyCount, level.enemyHeroes.length, String(level.id));
    assert.ok(getTotalPlayers(level) >= 2 && getTotalPlayers(level) <= 8, String(level.id));
    const expectedSeats = ['main', ...Array.from({ length: level.allyCount - 1 }, (_, index) => `ally${index + 1}`), ...level.enemyHeroes];
    assert.equal(new Set(level.turnOrder).size, level.turnOrder.length, String(level.id));
    assert.deepEqual([...level.turnOrder].sort(), expectedSeats.sort(), String(level.id));
    for (const heroId of [...level.enemyHeroes, ...level.bannedHeroes]) assert.ok(getHeroById(heroId, baseline), `${level.id}/${heroId}`);
    const candidates = getCandidateHeroes(level, [], baseline);
    assert.ok(candidates.length >= level.allyCount, String(level.id));
    assert.ok(candidates.every(id => !level.bannedHeroes.includes(id) && getHeroById(id, baseline)));
    const selected = candidates.slice(0, Math.max(0, level.allyCount - 1));
    const pool = getCandidatePool(level, selected, baseline);
    assert.ok(pool.length > 0 && pool.length <= 3);
    assert.ok(pool.every(id => candidates.includes(id) && !selected.includes(id)));
  }
});

test('migration preserves special turn orders and the original stage-specific bans', () => {
  assert.deepEqual(getLevelById(8, baseline)!.turnOrder, ['venti', 'main', 'ally1', 'ally2', 'ally3', 'diluc', 'kaeya', 'eula']);
  assert.deepEqual(getLevelById(10, baseline)!.turnOrder, ['main', 'ally1', 'ally2', 'ningguang', 'jean']);
  assert.deepEqual(getLevelById(14, baseline)!.turnOrder, ['xiao', 'main', 'ally1', 'ganyu']);
  assert.deepEqual(getLevelById(20, baseline)!.turnOrder, ['zibai', 'xiao', 'main', 'ally1', 'ally2', 'ally3', 'venti', 'zhongli']);
  assert.deepEqual(getLevelById(35, baseline)!.turnOrder, ['raiden', 'main', 'ally1', 'ally2', 'ally3', 'yae', 'zhongli', 'venti']);
  // Bans are authored stage rules, not an automatically generated copy of the enemy roster.
  assert.deepEqual(getLevelById(16, baseline)!.bannedHeroes, ['ganyu', 'shenhe']);
  assert.ok(getCandidateHeroes(getLevelById(16, baseline)!, [], baseline).includes('zibai'));
});

test('published chapter requirements govern unlocks while account stars remain separate', () => {
  const installed = getContentCatalog();
  const records = getPVEStarRecords();
  const savedStars = { ...records };
  try {
    for (const key of Object.keys(records)) delete records[Number(key)];
    records[1] = 3;
    records[10] = 2;
    const updated = draft();
    updated.version = 'chapter-unlock-configuration';
    updated.chapters[1].requiredStars = 3;
    const newer = installContentCatalog(updated);
    const liyue = getChapterById('liyue', newer)!;
    assert.equal(isChapterUnlocked(liyue, 3, newer), false, 'level requirement still applies');
    assert.equal(isChapterUnlocked(liyue, 4, newer), true, 'uses the published three-star requirement');
    assert.equal(isChapterUnlocked(getChapterById('liyue', baseline)!, 60, baseline), false, 'old snapshots still require 20 stars');
    assert.equal(isChapterUnlocked(getChapterById('sumeru', newer)!, 60, newer), false, 'placeholder chapters remain closed');
    assert.equal(getChapterStars('mondstadt', newer), 3);
    assert.equal(getChapterStars('liyue', newer), 2);
    assert.equal(getPVEStarRecords(), records);
    assert.deepEqual(records, { 1: 3, 10: 2 });
    assert.ok(!Object.hasOwn(newer, 'pveStars'));
    assert.ok(newer.chapters.every(chapter => !Object.hasOwn(chapter, 'stars')));
  } finally {
    installContentCatalog(installed);
    for (const key of Object.keys(records)) delete records[Number(key)];
    Object.assign(records, savedStars);
  }
});

test('chapter and stage helpers honor a captured match instead of a newer global directory', () => {
  const previous = getContentCatalog();
  const originalChapter = getChapterById('mondstadt', previous)!;
  const originalLevel = getLevelById(1, previous)!;
  try {
    const updated = draft();
    updated.version = 'new-pve-configuration';
    updated.chapters[0].name = '蒙德配置新版';
    const changed = updated.chapters[0].levels[0];
    changed.name = '新版测试关卡';
    changed.enemyHeroes = ['jean'];
    changed.bannedHeroes = ['jean'];
    changed.turnOrder = ['main', 'ally1', 'ally2', 'jean'];
    const newer = installContentCatalog(updated);
    assert.equal(CHAPTERS, newer.chapters);
    assert.equal(getChapterById('mondstadt')!.name, '蒙德配置新版');
    assert.equal(getLevelById(1)!.name, '新版测试关卡');
    assert.equal(getChapterById('mondstadt', previous), originalChapter);
    assert.equal(getLevelById(1, previous), originalLevel);
    assert.equal(getChapterForLevel(1, previous), originalChapter);
    assert.deepEqual(getLevelById(1, previous)!.enemyHeroes, ['kaeya']);
    assert.ok(Object.isFrozen(originalChapter));
    assert.ok(Object.isFrozen(originalLevel.turnOrder));
    assert.throws(() => { originalLevel.turnOrder.reverse(); }, TypeError);
  } finally { installContentCatalog(previous); }
});

test('malformed chapter and stage configurations are rejected without replacing the active catalog', async t => {
  const invalid: Array<[string, (catalog: ContentCatalog) => void]> = [
    ['missing chapter directory', catalog => { delete (catalog as any).chapters; }],
    ['duplicate chapter ID', catalog => { catalog.chapters[1].id = catalog.chapters[0].id; }],
    ['negative level requirement', catalog => { catalog.chapters[0].requiredLevel = -1; }],
    ['fractional star requirement', catalog => { catalog.chapters[1].requiredStars = 1.5; }],
    ['duplicate global stage ID', catalog => { catalog.chapters[1].levels[0].id = 1; }],
    ['invalid stage ID', catalog => { catalog.chapters[0].levels[0].id = 0; }],
    ['no ally seat', catalog => { catalog.chapters[0].levels[0].allyCount = 0; }],
    ['more than eight seats', catalog => { catalog.chapters[0].levels[0].allyCount = 8; }],
    ['enemy count mismatch', catalog => { catalog.chapters[0].levels[0].enemyCount = 2; }],
    ['unknown enemy', catalog => { catalog.chapters[0].levels[0].enemyHeroes = ['unimplemented_hero']; }],
    ['unknown banned hero', catalog => { catalog.chapters[0].levels[0].bannedHeroes = ['unimplemented_hero']; }],
    ['repeated turn-order slot', catalog => { catalog.chapters[0].levels[0].turnOrder[1] = 'main'; }],
    ['missing turn-order slot', catalog => { catalog.chapters[0].levels[0].turnOrder.pop(); }],
    ['invalid ally slot', catalog => { catalog.chapters[0].levels[0].turnOrder[1] = 'ally99'; }],
    ['turn-order hero outside enemy roster', catalog => { catalog.chapters[0].levels[0].turnOrder[3] = 'venti'; }],
  ];
  const current = getContentCatalog();
  for (const [label, mutate] of invalid) {
    await t.test(label, () => {
      const updated = draft();
      mutate(updated);
      assert.throws(() => validateContentCatalog(updated), label);
      assert.throws(() => installContentCatalog(updated), label);
      assert.equal(getContentCatalog(), current);
    });
  }
});
