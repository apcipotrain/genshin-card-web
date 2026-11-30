// Database rule adapter. This file contains types and dispatch only; gameplay lives in SQL.
import { databaseClass, callDatabaseRule } from './rules/RuleRuntime';
import type {
  PlayerState, Card, EquipmentType, SuitType, ColorType, GenderType,
  ElementType, IPlayerDriver, GameContextSnapshot
} from './types';
import type { GameEvent } from './types';
import type { isSlash, getCardDetail, createVirtualCard, getCardColor } from './Card';
import type { DeckManager } from './DeckManager';
import type { EventBus } from './EventBus';
import type { DamageSystem } from './DamageSystem';
export interface EquipEffectManager {
  deck: DeckManager;
  eventBus: EventBus;
  damageSystem: DamageSystem;
  drivers: Map<number, IPlayerDriver>;
  allPlayers: PlayerState[];
  handleEquipPlay(card: Card, source: PlayerState): boolean;
  handleArmorOnResponse(target: PlayerState, requiredCardName: string, sourceCard: Card | null, source: PlayerState | null): Promise<boolean>;
  handleArmorBeforeDamage(target: PlayerState, damageRef: { value: number }, sourceCard: Card | null): void;
  handleArmorOnLose(target: PlayerState, oldArmor: Card): void;
  canSlashUnrestricted(source: PlayerState): boolean;
  modifySlashElementBeforeProcess(source: PlayerState, slashCard: Card): Promise<void>;
  shouldIgnoreArmor(source: PlayerState): boolean;
  handleWeaponBeforeDodge(source: PlayerState, target: PlayerState): Promise<void>;
  guanShiAxeUsedThisSlash: Map<number, boolean>;
  handleWeaponOnDodgeSuccess(source: PlayerState, target: PlayerState, slashCard: Card): Promise<boolean>;
  discardTwoForWeapon(source: PlayerState, weapon: Card): Promise<void>;
  resetGuanShiAxeForNewSlash(sourceId: number): void;
  handleWeaponOnHitBeforeDamage(source: PlayerState, target: PlayerState, damageRef: { value: number }): Promise<boolean>;
  handleWeaponAfterDamageEffect(source: PlayerState, target: PlayerState): void;
  tryZhanBaTransform(source: PlayerState): Card | null;
  tryZhanBaTransformInteractive(source: PlayerState): Promise<{ virtualSlash: Card; physicalCards: Card[] } | null>;
  buildContext(currentPlayerId: number): GameContextSnapshot;
}
export const EquipEffectManager = databaseClass<{ new(deck: DeckManager, eventBus: EventBus, damageSystem: DamageSystem, drivers: Map<number, IPlayerDriver>, allPlayers: PlayerState[]): EquipEffectManager }>('EquipEffectManager');
