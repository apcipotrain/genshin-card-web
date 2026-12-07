// PVE configuration is read from the same published database snapshot as heroes and skills.
import { CHAPTERS, getGods, getNonGods, type ContentCatalog } from './heroes';
import type { PVEChapter, PVELevel } from './ContentTypes';
export type { PVEChapter, PVELevel } from './ContentTypes';
export { CHAPTERS } from './heroes';

// Display only the signed-in account's server-confirmed progress. Browser history
// must never unlock another account's chapters or overwrite authoritative stars.
let _pveStars: Record<number, number> = {};

export function syncPVEStarsFromServer(stars: Record<number, number>): void {
  _pveStars = {};
  for (const [key, value] of Object.entries(stars ?? {})) {
    if (Number.isSafeInteger(Number(key)) && Number(key) > 0 && Number.isInteger(value) && value >= 1 && value <= 3) _pveStars[Number(key)] = value;
  }
}

export function getPVEStarRecords(): Record<number, number> { return { ..._pveStars }; }

export function getChapterById(id: string, catalog?: ContentCatalog): PVEChapter | undefined {
  return (catalog?.chapters ?? CHAPTERS).find(chapter => chapter.id === id);
}

export function getLevelById(id: number, catalog?: ContentCatalog): PVELevel | undefined {
  for (const chapter of catalog?.chapters ?? CHAPTERS) {
    const level = chapter.levels.find(level => level.id === id);
    if (level) return level;
  }
  return undefined;
}

export function getChapterForLevel(id: number, catalog?: ContentCatalog): PVEChapter | undefined {
  return (catalog?.chapters ?? CHAPTERS).find(chapter => chapter.levels.some(level => level.id === id));
}

export function getChapterStars(chapterId: string, catalog?: ContentCatalog): number {
  const chapter = getChapterById(chapterId, catalog);
  return chapter?.levels.reduce((sum, level) => sum + (getPVEStarRecords()[level.id] || 0), 0) ?? 0;
}

export function isChapterUnlocked(chapter: PVEChapter, playerLevel: number, catalog?: ContentCatalog): boolean {
  if (chapter.placeholder || playerLevel < chapter.requiredLevel) return false;
  const chapters = catalog?.chapters ?? CHAPTERS;
  const index = chapters.findIndex(candidate => candidate.id === chapter.id);
  if (index < 0) return false;
  return index === 0 || getChapterStars(chapters[index - 1].id, catalog) >= chapter.requiredStars;
}

export function getTotalPlayers(level: PVELevel): number { return level.allyCount + level.enemyCount; }

export function getCandidateHeroes(level: PVELevel, alreadyPicked: string[], catalog?: ContentCatalog): string[] {
  const banned = new Set([...level.bannedHeroes, ...alreadyPicked]);
  return [...getGods(catalog), ...getNonGods(catalog)].filter(hero => !banned.has(hero.id)).map(hero => hero.id);
}

export function pickAIAllyHeroes(level: PVELevel, picked: string[], catalog?: ContentCatalog): string[] {
  return [...getCandidateHeroes(level, picked, catalog)].sort(() => Math.random() - 0.5).slice(0, level.allyCount - 1);
}

export function getCandidatePool(level: PVELevel, alreadyPicked: string[], catalog?: ContentCatalog): string[] {
  return [...getCandidateHeroes(level, alreadyPicked, catalog)].sort(() => Math.random() - 0.5).slice(0, 3);
}
