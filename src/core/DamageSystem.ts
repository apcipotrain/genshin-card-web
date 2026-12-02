// Database rule adapter. This file contains types and dispatch only; gameplay lives in SQL.
import { databaseClass, callDatabaseRule } from './rules/RuleRuntime';
import type { announceSkill, logCardConversion } from './BattleLog';
import type {
  PlayerState, Card, RoleType, EquipmentType, IPlayerDriver, GameContextSnapshot
} from './types';
import type { GameEvent } from './types';
import type { getCardDetail, isSlash } from './Card';
import type { getRoleChineseName } from './Player';
import type { DeckManager } from './DeckManager';
import type { EventBus } from './EventBus';
import type { VoiceManager } from '../audio/VoiceManager';
export interface DamageSystem {
  deck: DeckManager;
  eventBus: EventBus;
  drivers: Map<number, IPlayerDriver>;
  allPlayers: PlayerState[];
  gameOverCallback: ((winner: string) => void) | null;
  equipBeforeDamageHandler: ((target: PlayerState, damage: { value: number }, sourceCard: Card | null) => void) | null;
  equipOnResponseHandler: ((target: PlayerState, cardName: string, sourceCard: Card | null, source: PlayerState | null) => Promise<boolean>) | null;
  shouldIgnoreArmorHandler: ((source: PlayerState) => boolean) | null;
  zhanBaHandler: ((player: PlayerState, isActive: boolean) => Card | null) | null;
  naviaRoseHandler: ((target: PlayerState, damageRef: { value: number }) => void) | null;
  onTransmitChain: ((target: PlayerState, damage: number, sourceCard: Card | null, source: PlayerState | null) => Promise<void>) | null;
  onKill: ((killer: PlayerState, victim: PlayerState) => void) | null;
  skillManager: {
    onAfterDamaged: (player: PlayerState, damage: number, sourceCard: Card | null, source: PlayerState | null) => Promise<void>;
    onHpChanged: (player: PlayerState, delta: number) => Promise<void>;
    onDying: (player: PlayerState) => Promise<{ intercepted: boolean; data?: any }>;
    onPlayerDeath: (deadPlayer: PlayerState) => void;
    onLeaderProtect: (player: PlayerState, damage: number) => number;
    onHolyFireDamage: (source: PlayerState) => void;
    onKinichAjaw: (source: PlayerState, target: PlayerState) => Promise<void>;
    getFireDamageBonus: (source: PlayerState) => number;
    onJadeProtect: (player: PlayerState, damage: number) => number;
    onDehyaMercenaryProtect: (target: PlayerState, damage: number) => Promise<{ protect: boolean; damage: number }>;
    onDealingDamage: (source: PlayerState, target: PlayerState, damage: number, sourceCard: Card | null) => Promise<{ intercepted: boolean; data?: any }>;
    tryUseMarkerAsWine: (playerId: number) => boolean;
    onHealthLoss: (player: PlayerState, amount: number, sourceName: string) => void;
    isYelanDamageHealthLoss: (source: PlayerState) => boolean;
    getFrostMoonOwner: () => PlayerState | null;
    onFrostMoonRedirect: (target: PlayerState, damage: number, source: PlayerState | null) => { redirected: boolean; newTarget: PlayerState };
    onAfterCardPlay: (player: PlayerState, card?: Card) => Promise<void>;
    checkFrostMark: (target: PlayerState, sourceCard: Card | null) => number;
    isImmuneToFire: (player: PlayerState) => boolean;
    getData: (playerId: number) => any;
  } | null;
  setGameOverCallback(cb: (winner: string) => void): void;
  applyHpChange(target: PlayerState, amount: number, sourceCard?: Card | null, source?: PlayerState | null, isChainedTransmission?: boolean): Promise<void>;
  applyHealthLoss(target: PlayerState, amount: number, sourceName?: string): Promise<void>;
  handleDyingStatus(dyingPlayer: PlayerState, sourceCard: Card | null, source: PlayerState | null): Promise<void>;
  executeDeath(victim: PlayerState, killer: PlayerState | null): void;
  askForResponse(target: PlayerState, cardName: string, sourceCard: Card | null, source: PlayerState | null, driver: IPlayerDriver, extraCtx?: Partial<{ dyingPlayerId: number }>): Promise<Card | null>;
  askForSuitResponse(target: PlayerState, requiredSuit: string, sourceCard: Card | null, source: PlayerState | null, driver: IPlayerDriver): Promise<Card | null>;
  checkGameOver(): string | null;
  checkPVEGameOver(): string | null;
}
export const DamageSystem = databaseClass<{ new(deck: DeckManager, eventBus: EventBus, drivers: Map<number, IPlayerDriver>, allPlayers: PlayerState[]): DamageSystem }>('DamageSystem');
