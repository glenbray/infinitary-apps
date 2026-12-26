import type { Card } from "@shared/cards";
import { ReadRound } from "../plugins/reads/oneTime";
import type { ShellGet } from "./store";

/**
 * Reads the cards again and applies them, unless a push replaced the owner's
 * list while the read was out: that push is newer. `settled` runs in the same
 * callback with what was read, so what it sets lands in the same render as
 * the cards.
 */
export function readCardsAgain(
  get: ShellGet,
  settled?: (listed: Card[]) => void,
  round = new ReadRound(),
): Promise<void> {
  const ownedAtRead = get().ownedCards;
  return round
    .ask("inf:cards:list", [], () => window.infinitary.cards.list())
    .then((cards) => {
      if (get().ownedCards === ownedAtRead) get().applyCards(cards);
      settled?.(cards);
    });
}
