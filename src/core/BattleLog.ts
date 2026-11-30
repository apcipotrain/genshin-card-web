import { GameEvent, type Card, type PlayerState } from './types';
import type { EventBus } from './EventBus';
import { getCardDetail } from './Card';
import { VoiceManager } from '../audio/VoiceManager';

/** Keep the public skill notice and the battle chronicle on the same rule path. */
export function announceSkill(bus: EventBus, player: PlayerState, skillName: string, heroId = player.heroId): void {
  bus.emit(GameEvent.Log, {
    message: `${player.name} 触发了【${skillName}】。`,
    playerId: player.id,
    skillName,
  });
  VoiceManager.getInstance(bus).playSkillVoice(heroId, skillName, player.id);
}

/** Only call when the physical cards have become public through use or response. */
export function logCardConversion(
  bus: EventBus, player: PlayerState, skillName: string, originalCards: Card[], effectiveName: string,
): void {
  bus.emit(GameEvent.Log, {
    message: `【${skillName}】${player.name} 将原牌 ${originalCards.map(getCardDetail).join('、')} 当作【${effectiveName}】使用或打出。`,
    playerId: player.id,
    skillName,
  });
}
