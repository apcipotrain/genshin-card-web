// Database rule adapter. This file contains types and dispatch only; gameplay lives in SQL.
import { databaseClass, callDatabaseRule } from './rules/RuleRuntime';
import type {
  PlayerState, RoleType, GenderType, EquipmentType, Card, GameContextSnapshot
} from './types';
import type { isSlash } from './Card';
import type { getDistance } from './DistanceCalc';
export function createPlayer(id: number, playerName: string, heroId: string, heroName: string, gender: GenderType, maxHp: number, region?: any): PlayerState { return callDatabaseRule<PlayerState>('createPlayer', [id, playerName, heroId, heroName, gender, maxHp, region]); }
export function getHandLimit(player: PlayerState): number { return callDatabaseRule<number>('getHandLimit', [player]); }
export function getWeaponRange(player: PlayerState): number { return callDatabaseRule<number>('getWeaponRange', [player]); }
export function hasHandCards(player: PlayerState): boolean { return callDatabaseRule<boolean>('hasHandCards', [player]); }
export function getRoleChineseName(role: RoleType): string { return callDatabaseRule<string>('getRoleChineseName', [role]); }
export function areRescueTeammates(player: PlayerState, other: PlayerState): boolean { return callDatabaseRule<boolean>('areRescueTeammates', [player, other]); }
export function clonePlayerState(player: PlayerState): PlayerState { return callDatabaseRule<PlayerState>('clonePlayerState', [player]); }
export function isResponseCardConversion(state: PlayerState, card: Card, cardName: string, stance: string): boolean { return callDatabaseRule<boolean>('isResponseCardConversion', [state, card, cardName, stance]); }
export function getResponseCards(state: PlayerState, cardName: string, ctx: GameContextSnapshot, nativeFirst?: any, useInitialStance?: any): Card[] { return callDatabaseRule<Card[]>('getResponseCards', [state, cardName, ctx, nativeFirst, useInitialStance]); }
export function getResponseConversionLabel(state: PlayerState, card: Card, cardName: string, ctx: GameContextSnapshot, useInitialStance?: any): string | null { return callDatabaseRule<string | null>('getResponseConversionLabel', [state, card, cardName, ctx, useInitialStance]); }
export function getPlayPhaseHint(state: PlayerState, ctx: GameContextSnapshot): string { return callDatabaseRule<string>('getPlayPhaseHint', [state, ctx]); }
export function canPlayCardInUI(card: Card, state: PlayerState, ctx: GameContextSnapshot, skillManager: any): boolean { return callDatabaseRule<boolean>('canPlayCardInUI', [card, state, ctx, skillManager]); }
export function getManualSkillCardSelection(state: PlayerState, skillId: string): { indices: number[]; hint: string } | null { return callDatabaseRule<{ indices: number[]; hint: string } | null>('getManualSkillCardSelection', [state, skillId]); }
export function getEquipmentSkillPlayChoice(skillId: string): number | null { return callDatabaseRule<number | null>('getEquipmentSkillPlayChoice', [skillId]); }
export function getMetaphorCardNames(): string[] { return callDatabaseRule<string[]>('getMetaphorCardNames', []); }
export function getSharedHandPartner(state: PlayerState, players: PlayerState[], skillManager: any, aliveOnly?: any): PlayerState | undefined { return callDatabaseRule<PlayerState | undefined>('getSharedHandPartner', [state, players, skillManager, aliveOnly]); }
export function useSharedHandCard(state: PlayerState, partner: PlayerState, index: number): number { return callDatabaseRule<number>('useSharedHandCard', [state, partner, index]); }
export function getEquipmentSkillActions(state: PlayerState): any[] { return callDatabaseRule<any[]>('getEquipmentSkillActions', [state]); }
export function getVentiFreeChoices(state: PlayerState): {
  title: string; description: string;
  choices: Array<{ value: number; handLimit: number; label: string; confirmLabel: string }>;
  current: { value: number; handLimit: number; label: string; confirmLabel: string };
} { return callDatabaseRule<{
  title: string; description: string;
  choices: Array<{ value: number; handLimit: number; label: string; confirmLabel: string }>;
  current: { value: number; handLimit: number; label: string; confirmLabel: string };
}>('getVentiFreeChoices', [state]); }
export function getCompositeSkillSelection(): { count: number; title: string; description: string } { return callDatabaseRule<{ count: number; title: string; description: string }>('getCompositeSkillSelection', []); }
export function getDefaultCompositeSelection(state: PlayerState): number[] { return callDatabaseRule<number[]>('getDefaultCompositeSelection', [state]); }
