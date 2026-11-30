export type SkillType = 'active' | 'passive' | 'trigger' | 'limited';

export interface HeroSkillData {
  id: string;
  name: string;
  desc: string;
  type: SkillType;
  handlerKey: string;
  parameters: Record<string, number>;
  aliases: string[];
}

export interface HeroData {
  id: string;
  name: string;
  enName: string;
  title: string;
  region: string;
  element: string;
  maxHp: number;
  isGod: boolean;
  gender: 'male' | 'female';
  role: string;
  skillName?: string;
  skillDesc?: string;
  skills?: HeroSkillData[];
}

export interface PVELevel {
  id: number;
  name: string;
  enemyCount: number;
  allyCount: number;
  enemyHeroes: string[];
  turnOrder: string[];
  bannedHeroes: string[];
  description: string;
}

export interface PVEChapter {
  id: string;
  name: string;
  nameEn: string;
  region: string;
  cssClass: string;
  desc: string;
  requiredLevel: number;
  requiredStars: number;
  placeholder: boolean;
  levels: PVELevel[];
}

export interface ContentCatalog {
  schemaVersion: 3;
  version: string;
  heroes: HeroData[];
  chapters: PVEChapter[];
  rules: { format: 'skill-ir-v1'; entry: 'SkillManager'; program: import('../core/rules/RuleVM').RuleProgram };
}
