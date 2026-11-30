// Synchronous catalog reads after the application has loaded a published database snapshot.
// Seed content lives only in the Java backend resource, not in the production browser bundle.
import type { ContentCatalog, HeroData, HeroSkillData, PVEChapter } from './ContentTypes';
import { validateContentCatalog } from './ContentValidation';
export type { ContentCatalog, HeroData, HeroSkillData } from './ContentTypes';
export { validateContentCatalog } from './ContentValidation';

export let ALL_HEROES: HeroData[] = [];
export let CHAPTERS: PVEChapter[] = [];
let currentCatalog: ContentCatalog | null = null;

export function getContentCatalog(): ContentCatalog {
  if (!currentCatalog) throw new Error('角色技能目录尚未加载，请先连接 Java 后端');
  return currentCatalog;
}

export function installContentCatalog(input: unknown): ContentCatalog {
  const catalog = validateContentCatalog(input);
  currentCatalog = catalog;
  ALL_HEROES = catalog.heroes;
  CHAPTERS = catalog.chapters;
  return catalog;
}

/** Fetch without installing: concurrent callers may be preparing different matches. */
export async function loadContentCatalog(baseUrl = '/api/content/catalog', version?: string): Promise<ContentCatalog> {
  const url = baseUrl.replace(/\/+$/, '') + (version ? '/' + encodeURIComponent(version) : '');
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10000);
  try {
    const response = await fetch(url, { signal: abort.signal, cache: 'no-store' });
    if (!response.ok) throw new Error(`角色技能目录读取失败（HTTP ${response.status}）`);
    const catalog = validateContentCatalog(await response.json());
    if (version && catalog.version !== version) throw new Error('角色技能目录版本不匹配');
    return catalog;
  } finally { clearTimeout(timer); }
}

export function getGods(catalog?: ContentCatalog): HeroData[] {
  return (catalog?.heroes ?? ALL_HEROES).filter(hero => hero.isGod);
}

export function getNonGods(catalog?: ContentCatalog): HeroData[] {
  return (catalog?.heroes ?? ALL_HEROES).filter(hero => !hero.isGod);
}

export function getHeroById(id: string, catalog?: ContentCatalog): HeroData | undefined {
  return (catalog?.heroes ?? ALL_HEROES).find(hero => hero.id === id);
}

export function getHeroByName(name: string, catalog?: ContentCatalog): HeroData | undefined {
  return (catalog?.heroes ?? ALL_HEROES).find(hero => hero.name === name);
}

export function getSkillById(id: string, catalog = getContentCatalog()): HeroSkillData | undefined {
  for (const hero of catalog.heroes) {
    const skill = hero.skills?.find(skill => skill.id === id);
    if (skill) return skill;
  }
  return undefined;
}
