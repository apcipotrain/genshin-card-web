// Database-derived lookups only. No character list, defaults or handler bindings live here.
import { getContentCatalog, type ContentCatalog, type HeroSkillData } from './heroes';
export type SkillKind = HeroSkillData['type'];
export type SkillBinding = HeroSkillData;
export type BoundSkill = HeroSkillData & { heroId: string };
const indices = new WeakMap<ContentCatalog, Map<string, BoundSkill>>();
function index(catalog: ContentCatalog): Map<string, BoundSkill> {
  let result = indices.get(catalog);
  if (!result) {
    result = new Map();
    for (const hero of catalog.heroes) for (const skill of hero.skills ?? []) {
      const binding = { ...skill, heroId: hero.id };
      for (const key of [skill.handlerKey, ...skill.aliases]) result.set(key, binding);
    }
    indices.set(catalog, result);
  }
  return result;
}
export function getHeroSkillBindings(heroId: string, catalog = getContentCatalog()): readonly SkillBinding[] {
  return catalog.heroes.find(hero => hero.id === heroId)?.skills ?? [];
}
export function getSkillBindingByHandler(handler: string, catalog = getContentCatalog()): BoundSkill | undefined {
  const prefixes = catalog.rules.program.aliasPrefixes ?? [];
  for (;;) {
    const prefix = prefixes.find(value => value.length > 0 && handler.startsWith(value));
    if (!prefix) break;
    handler = handler.slice(prefix.length);
  }
  return index(catalog).get(handler);
}
