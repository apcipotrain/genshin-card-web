/** Seat one is the selected monarch; every other participant draws a random seat. */
export function arrangePvpSeats<T extends { index: number }>(
  slots: readonly T[], monarchSlotIndex: number, random: () => number = Math.random,
): T[] {
  const monarch = slots.find(slot => slot.index === monarchSlotIndex);
  if (!monarch) throw new Error(`主公房间槽位 ${monarchSlotIndex} 不存在`);
  const others = slots.filter(slot => slot !== monarch);
  for (let i = others.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [others[i], others[j]] = [others[j], others[i]];
  }
  return [monarch, ...others];
}
