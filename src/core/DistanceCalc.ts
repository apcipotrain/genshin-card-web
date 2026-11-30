// Database rule adapter. This file contains types and dispatch only; gameplay lives in SQL.
import { databaseClass, callDatabaseRule } from './rules/RuleRuntime';
import type { PlayerState, EquipmentType } from './types';
export function getDistance(source: PlayerState, target: PlayerState, allPlayers: PlayerState[]): number { return callDatabaseRule<number>('getDistance', [source, target, allPlayers]); }
export function isInRange(source: PlayerState, target: PlayerState, range: number, allPlayers: PlayerState[]): boolean { return callDatabaseRule<boolean>('isInRange', [source, target, range, allPlayers]); }
export function getAlivePlayers(players: PlayerState[]): PlayerState[] { return callDatabaseRule<PlayerState[]>('getAlivePlayers', [players]); }
export function findNextAlivePlayer(currentIndex: number, players: PlayerState[]): number { return callDatabaseRule<number>('findNextAlivePlayer', [currentIndex, players]); }
