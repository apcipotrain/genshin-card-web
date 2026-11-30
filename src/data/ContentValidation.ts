import { validateRuleProgram } from '../core/rules/RuleValidation';
import type { ContentCatalog, HeroData, HeroSkillData, SkillType, PVEChapter, PVELevel } from './ContentTypes';

const identifier = /^[a-zA-Z0-9_.-]{1,96}$/;
const kinds = new Set<SkillType>(['active', 'passive', 'trigger', 'limited']);
const elements = new Set(['风', '岩', '雷', '草', '水', '火', '冰']);

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}格式无效`);
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, max = 200, empty = false): string {
  if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > max) throw new Error(`${label}无效`);
  return value;
}

function id(value: unknown, label: string): string {
  const result = text(value, label, 96);
  if (!identifier.test(result)) throw new Error(`${label}无效`);
  return result;
}

export function freezeContent<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeContent(child);
    Object.freeze(value);
  }
  return value;
}

/** Validate the published catalog against the rule handlers supported by this application build. */
export function validateContentCatalog(input: unknown): ContentCatalog {
  const source = object(input, '角色技能目录');
  if (source.schemaVersion !== 3) throw new Error('游戏内容配置版本不兼容，请先导入数据库规则或更新客户端');
  const version = id(source.version, '目录版本');
  if (!Array.isArray(source.heroes) || !source.heroes.length || source.heroes.length > 200)
    throw new Error('角色目录不完整');
  const heroIds = new Set<string>();
  const skillIds = new Set<string>();
  const handlers = new Set<string>();
  const heroes = source.heroes.map((value): HeroData => {
    const hero = object(value, '角色');
    const heroId = id(hero.id, '角色ID');
    if (heroIds.has(heroId)) throw new Error(`角色ID重复：${heroId}`);
    heroIds.add(heroId);
    if (!Number.isInteger(hero.maxHp) || (hero.maxHp as number) < 1 || (hero.maxHp as number) > 20)
      throw new Error(`角色体力上限无效：${heroId}`);
    if (hero.gender !== 'male' && hero.gender !== 'female') throw new Error(`角色性别无效：${heroId}`);
    if (typeof hero.isGod !== 'boolean' || !elements.has(hero.element as string)) throw new Error(`角色属性无效：${heroId}`);
    if (!Array.isArray(hero.skills) || !hero.skills.length || hero.skills.length > 20) throw new Error(`技能目录不完整：${heroId}`);
    const skills = hero.skills.map((value): HeroSkillData => {
      const skill = object(value, '技能');
      const skillId = id(skill.id, '技能ID');
      const handlerKey = id(skill.handlerKey, '执行器标识');
      if (skillIds.has(skillId) || !kinds.has(skill.type as SkillType)) throw new Error(`技能ID重复或类型无效：${heroId}/${skillId}`);
      if (!Array.isArray(skill.aliases) || skill.aliases.length > 20) throw new Error('技能别名无效');
      const aliases = skill.aliases.map(value => id(value, '技能别名'));
      for (const key of [handlerKey, ...aliases]) {
        if (handlers.has(key)) throw new Error('执行器标识或别名重复');
        handlers.add(key);
      }
      skillIds.add(skillId);
      const sourceParameters = object(skill.parameters, '技能参数');
      const expected = Object.keys(sourceParameters).sort();
      if (expected.length > 64) throw new Error('技能参数过多');
      const parameters: Record<string, number> = {};
      for (const key of expected) {
        const parameter = sourceParameters[key];
        id(key, '参数标识');
        if (!Number.isInteger(parameter) || Math.abs(parameter as number) > 1_000_000)
          throw new Error(`技能参数无效：${skillId}/${key}`);
        parameters[key] = parameter as number;
      }
      return { id: skillId, name: text(skill.name, '技能名称'), desc: text(skill.desc, '技能描述', 16384),
        type: skill.type as SkillType, handlerKey, parameters, aliases };
    });
    return { id: heroId, name: text(hero.name, '角色名称'), enName: text(hero.enName, '角色英文名'),
      title: text(hero.title, '角色称号', 500, true), region: text(hero.region, '角色地区'), element: hero.element as string,
      maxHp: hero.maxHp as number, isGod: hero.isGod, gender: hero.gender, role: text(hero.role, '角色定位'),
      skillName: text(hero.skillName ?? '', '技能摘要', 2000, true), skillDesc: text(hero.skillDesc ?? '', '技能概述', 16384, true), skills };
  });
  if (!Array.isArray(source.chapters) || !source.chapters.length || source.chapters.length > 100)
    throw new Error('章节目录不完整');
  const chapterIds = new Set<string>();
  const levelIds = new Set<number>();
  let previousMaxStars = 0;
  const whole = (value: unknown, label: string, min: number, max: number): number => {
    if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) throw new Error(`${label}无效`);
    return value as number;
  };
  const strings = (value: unknown, label: string, limit: number): string[] => {
    if (!Array.isArray(value) || value.length > limit || value.some(item => typeof item !== 'string') || new Set(value).size !== value.length)
      throw new Error(`${label}无效或重复`);
    return [...value];
  };
  const chapters = source.chapters.map((value, chapterIndex): PVEChapter => {
    const chapter = object(value, '章节');
    const chapterId = id(chapter.id, '章节ID');
    if (chapterIds.has(chapterId)) throw new Error('章节ID重复');
    chapterIds.add(chapterId);
    const cssClass = text(chapter.cssClass, '章节样式', 80);
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(cssClass)) throw new Error('章节样式无效');
    const requiredLevel = whole(chapter.requiredLevel, '章节等级要求', 1, 60);
    const requiredStars = whole(chapter.requiredStars, '章节星数要求', 0, 999999);
    if (chapterIndex === 0 && requiredStars !== 0) throw new Error('首章不能要求前置星数');
    if (typeof chapter.placeholder !== 'boolean' || !Array.isArray(chapter.levels) || chapter.levels.length > 1000
        || chapter.placeholder !== (chapter.levels.length === 0)) throw new Error('章节开放状态与关卡列表不一致');
    const levels = chapter.levels.map((value): PVELevel => {
      const level = object(value, '关卡');
      const levelId = whole(level.id, '关卡ID', 1, 999999);
      if (levelIds.has(levelId)) throw new Error('关卡ID重复');
      levelIds.add(levelId);
      if (levelIds.size > 1000) throw new Error('关卡总数不能超过1000');
      const allyCount = whole(level.allyCount, '我方人数', 1, 7);
      const enemyCount = whole(level.enemyCount, '敌方人数', 1, 7);
      if (allyCount + enemyCount > 8) throw new Error('关卡总人数不能超过8人');
      const enemyHeroes = strings(level.enemyHeroes, '敌将列表', 7);
      const bannedHeroes = strings(level.bannedHeroes, '禁选列表', heroes.length);
      if (enemyHeroes.length !== enemyCount || [...enemyHeroes, ...bannedHeroes].some(heroId => !heroIds.has(heroId)))
        throw new Error('关卡引用了未知角色或敌方人数不匹配');
      if (heroes.length - bannedHeroes.length < allyCount) throw new Error('关卡可选角色不足');
      const turnOrder = strings(level.turnOrder, '座位顺序', 8);
      const expected = ['main', ...Array.from({ length: allyCount - 1 }, (_, index) => `ally${index + 1}`), ...enemyHeroes];
      if (turnOrder.length !== expected.length || turnOrder.some(seat => !expected.includes(seat))) throw new Error('座位顺序必须完整包含所有参战角色');
      return { id: levelId, name: text(level.name, '关卡名称', 256), allyCount, enemyCount, enemyHeroes, turnOrder, bannedHeroes,
        description: text(level.description ?? '', '关卡说明', 16384, true) };
    });
    if (chapterIndex > 0 && !chapter.placeholder && requiredStars > previousMaxStars)
      throw new Error('章节星数要求超过前一章节可获得的星数');
    previousMaxStars = levels.length * 3;
    return { id: chapterId, name: text(chapter.name, '章节名称', 160), nameEn: text(chapter.nameEn, '章节英文名', 160),
      region: text(chapter.region, '章节地区', 40), cssClass, desc: text(chapter.desc, '章节说明', 16384, true),
      requiredLevel, requiredStars, placeholder: chapter.placeholder, levels };
  });
  const rules = object(source.rules, '数据库规则');
  if (rules.format !== 'skill-ir-v1' || rules.entry !== 'SkillManager') throw new Error('数据库规则格式不兼容');
  const program = validateRuleProgram(rules.program);
  if (!Array.isArray(program.regions) || heroes.some(hero => !program.regions!.includes(hero.region)) || chapters.some(chapter => !program.regions!.includes(chapter.region))) throw new Error('地区未在数据库规则中声明');
  if (!Array.isArray(program.bindings) || program.bindings.length !== heroes.length) throw new Error('角色与数据库规则绑定不完整');
  for (const [index, hero] of heroes.entries()) {
    const binding = program.bindings[index];
    if (!binding || binding.heroId !== hero.id || binding.name !== hero.name || binding.enName !== hero.enName || binding.isGod !== hero.isGod
        || !Array.isArray(binding.skills) || binding.skills.length !== hero.skills!.length) throw new Error('角色与数据库规则不兼容');
    for (const [skillIndex, skill] of hero.skills!.entries()) {
      const rule = binding.skills[skillIndex];
      if (!rule || rule.id !== skill.id || rule.name !== skill.name || rule.handlerKey !== skill.handlerKey || rule.kind !== skill.type
          || JSON.stringify(rule.aliases) !== JSON.stringify(skill.aliases) || !rule.parameters
          || Object.keys(rule.parameters).sort().join('|') !== Object.keys(skill.parameters).sort().join('|')) throw new Error('技能与数据库规则不兼容');
      for (const [key, value] of Object.entries(skill.parameters)) {
        const range = rule.parameters[key];
        if (!range || !Number.isInteger(range.min) || !Number.isInteger(range.max) || range.min > range.max || value < range.min || value > range.max) throw new Error('技能参数超过数据库规则范围');
      }
    }
  }
  return freezeContent({ schemaVersion: 3, version, heroes, chapters, rules: { format: 'skill-ir-v1', entry: 'SkillManager', program } });
}
