// Database rule adapter. This file contains types and dispatch only; gameplay lives in SQL.
import { databaseClass, callDatabaseRule } from '../core/rules/RuleRuntime';
import type {
  IPlayerDriver, PlayerState, Card, CardType, EquipmentType,
  RoleType, SuitType, ElementType, GameContextSnapshot, ZoneSelection
} from '../core/types';
import type { isSlash, getCardDetail, getCardColor, ColorType, getMagicSubType, MagicTimeType } from '../core/Card';
import type { areRescueTeammates, getWeaponRange, hasHandCards, getRoleChineseName } from '../core/Player';
import type { getDistance, isInRange, getAlivePlayers } from '../core/DistanceCalc';
export interface AIDriver {
  playerId: number;
  isAutomated: any;
  lastCtx: GameContextSnapshot | null;
  getMe(ctx: GameContextSnapshot): PlayerState;
  promptPlayCard(state: PlayerState, ctx: GameContextSnapshot): Promise<number>;
  getNextBestCardIndex(state: PlayerState, ctx: GameContextSnapshot, excludeIds: Set<number>): number;
  sortCardsByPriority(me: PlayerState, ctx: GameContextSnapshot, excludeIds?: Set<number>): Card[];
  scoreCard(card: Card, me: PlayerState, ctx: GameContextSnapshot, enemies: PlayerState[], allies: PlayerState[]): number;
  promptTarget(state: PlayerState, validTargets: number[], reason: string, ctx: GameContextSnapshot): Promise<number | null>;
  isDefensiveSkill(reason: string): boolean;
  promptResponse(state: PlayerState, cardName: string, ctx: GameContextSnapshot): Promise<Card | null>;
  promptZone(state: PlayerState, targetId: number, ctx: GameContextSnapshot): Promise<ZoneSelection | null>;
  promptZhanBa(state: PlayerState, ctx: GameContextSnapshot): Promise<[number, number] | null>;
  promptDiscard(state: PlayerState, ctx: GameContextSnapshot): Promise<number>;
  promptNullification(state: PlayerState, ctx: GameContextSnapshot): Promise<boolean>;
  promptArmorTrigger(state: PlayerState, armorName: string, ctx: GameContextSnapshot): Promise<boolean>;
  promptWeaponEffect(state: PlayerState, weaponName: string, ctx: GameContextSnapshot): Promise<boolean>;
  promptIronChainMode(state: PlayerState, ctx: GameContextSnapshot): Promise<'recast' | 'chain'>;
  promptAmazingGrace(state: PlayerState, tableCards: Card[], ctx: GameContextSnapshot): Promise<number>;
  promptShowCard(state: PlayerState, ctx: GameContextSnapshot): Promise<number>;
  promptSelectCard(state: PlayerState, validCards: Card[], ctx: GameContextSnapshot): Promise<number>;
  promptSelectCard(state: PlayerState, title: string, filter: (card: Card) => boolean, ctx: GameContextSnapshot): Promise<number>;
  promptSelectCard(state: PlayerState, arg2: Card[] | string, arg3?: any, arg4?: any): Promise<number>;
  promptGenderWeapon(state: PlayerState, attackerName: string, ctx: GameContextSnapshot): Promise<'discard' | 'draw'>;
  getCardRetainPriority(card: Card): number;
  isEnemy(me: PlayerState, other: PlayerState): boolean;
  getEnemies(me: PlayerState, ctx: GameContextSnapshot): PlayerState[];
  getAllies(me: PlayerState, ctx: GameContextSnapshot): PlayerState[];
  promptYesNo(question: string): Promise<boolean>;
  promptVentiFree(state: PlayerState): Promise<number>;
  promptActiveSkill(state: PlayerState, availableSkills: { id: string; name: string; description: string }[], ctx: GameContextSnapshot): string | null;
  evaluateSkill(skillId: string, me: PlayerState, ctx: GameContextSnapshot, enemies: PlayerState[], allies: PlayerState[]): boolean;
  evaluateYaeCharm(me: PlayerState, ctx: GameContextSnapshot, enemies: PlayerState[]): boolean;
  evaluateXilonenCraft(me: PlayerState, ctx: GameContextSnapshot, enemies: PlayerState[], allies: PlayerState[]): boolean;
  evaluateXilonenBlessing(me: PlayerState, ctx: GameContextSnapshot, enemies: PlayerState[], allies: PlayerState[]): boolean;
  evaluateZhongliContract(me: PlayerState, ctx: GameContextSnapshot): boolean;
  evaluateZhongliLeisure(me: PlayerState, ctx: GameContextSnapshot, enemies: PlayerState[]): boolean;
  promptRansackHand(state: PlayerState, targetId: number, ctx: GameContextSnapshot): Promise<number>;
  promptDiscardMulti(state: PlayerState, count: number, ctx: GameContextSnapshot): Promise<number[]>;
  promptMagicGuess(state: PlayerState, ctx: GameContextSnapshot): Promise<boolean>;
  promptNaviaPersuadeMode(state: PlayerState, ctx: GameContextSnapshot): Promise<number>;
}
export const AIDriver = databaseClass<{ new(playerId: number, catalog?: import('../data/heroes').ContentCatalog): AIDriver }>('AIDriver');
