import { GameEvent, RoleType, type PlayerState } from '../src/core/types.js';

/** Back indices belong to this snapshot, never to a real card's identifier or attributes. */
const cardBacks = (count: number) => Array.from({ length: count }, () => ({ hidden: true }));
const privateCardFields = new Set([
  '_originalCard', 'knowledgeCards', 'mapleLeaves', 'kayeaMarkers', 'dilucMarkers',
  'varkaLetters', 'mercenaryCards', 'springCard', '_nefurSecretMark', 'secretMarkedCard',
]);
const cardDetailFields = new Set(['cardName', 'cardId', 'cardSuit', 'cardNumber', 'suit', 'number']);

function isPlayer(value: any): value is PlayerState {
  return typeof value?.id === 'number' && typeof value.heroId === 'string' && Array.isArray(value.handCards);
}

function isCard(value: any): boolean {
  return typeof value?.id === 'number' && typeof value.name === 'string'
    && typeof value.suit === 'string' && typeof value.number === 'number';
}

/** Snapshot, event and prompt serialization share the same server-controlled visibility boundary. */
export function serializeForPvpViewer(data: unknown, viewerPlayerId: number,
  authorizedHandPlayerIds: ReadonlySet<number> = new Set()): any {
  // Only the server may derive this set from an active skill's ownership/state.
  const canSeeHand = (playerId: number) => playerId === viewerPlayerId || authorizedHandPlayerIds.has(playerId);
  function visit(value: any, hideCardDetails = false): any {
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(item => visit(item, hideCardDetails));
    if (hideCardDetails && isCard(value)) return { hidden: true };

    if (isPlayer(value)) {
      // Do not even traverse a hidden hand before replacing it with backs.
      const player = copy(value, false, 'handCards');
      player.handCardCount = value.handCards.length;
      player.handCards = canSeeHand(value.id)
        ? value.handCards.map(card => visit(card)) : cardBacks(value.handCards.length);
      if (value.id !== viewerPlayerId && !value.isDead && value.role !== RoleType.Monarch) player.role = 'Unknown';
      return player;
    }

    const payload = value.data;
    if (typeof value.type === 'string' && payload && typeof payload === 'object') {
      // GameHost filters these before broadcasting too; nested/private events must stay private here.
      if (Array.isArray(payload.visibleTo) && !payload.visibleTo.includes(viewerPlayerId)) return null;
      if (value.type === GameEvent.CardDrawn && !canSeeHand(payload.playerId)) {
        const event = copy(value, false, 'data');
        event.data = copy(payload, true);
        if (Array.isArray(payload.cards)) event.data.cards = cardBacks(payload.cards.length);
        return event;
      }
      if (value.type === GameEvent.CardStolen && payload.zone !== 'equip' && payload.zone !== 'judge'
          && !canSeeHand(payload.sourceId) && !canSeeHand(payload.targetId)) {
        const event = copy(value, false, 'data');
        event.data = copy(payload, true);
        // Clients can still render the transfer animation without learning the hidden hand card.
        event.data.cardName = '手牌';
        return event;
      }
    }
    return copy(value, hideCardDetails);
  }

  function copy(value: any, hideCardDetails: boolean, omit?: string): any {
    const result: Record<string, any> = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === omit || typeof child === 'function' || privateCardFields.has(key)
          || (hideCardDetails && cardDetailFields.has(key))) continue;
      // Cards can refer back to an owner whose hand or equipment contains the card.
      result[key] = key === 'cardSource' ? null : visit(child, hideCardDetails);
    }
    return result;
  }

  // Retain the previous JSON wire semantics (undefined/functions omitted, getters evaluated).
  const projected = visit(data);
  return projected === undefined ? undefined : JSON.parse(JSON.stringify(projected));
}
