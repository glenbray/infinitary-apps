import type { Card } from "@shared/cards";
import { ANSWER_LOST } from "@shared/connection";
import * as m from "@shared/i18n/messages.generated";
import { type CardIntent, cardEvidence } from "@shared/intents";
import { linkCameBack } from "../devices/viewWords";
import { readCardsAgain } from "./cardsReadAgain";
import { withoutKey } from "./stack";
import type { ShellGet, ShellSet, ShellState } from "./store";

// The captain's own card moves, drawn at the press over the owner's list and
// settled by it: the shared intent table's close, putAside and bringBack
// (src/shared/intents.ts, "How an intent settles").

export type CardMoveIntent = CardIntent &
  (
    | {
        kind: "close" | "putAside";
        lifecycle?: string | undefined;
        offer?: string | undefined;
      }
    | { kind: "bringBack" }
  );

/** One move and how its request stands: `lost` when the link dropped before the answer. */
export type CardMove = { intent: CardMoveIntent; state: "sent" | "accepted" | "lost" };

/** How long an accepted move waits for the next list: the table's 15 seconds. */
export const ACCEPTED_MOVE_WAIT_MS = 15_000;

/**
 * The moves `listed` leaves unsettled. A card's moves settle in the order
 * they were sent: while an earlier one waits, the list predates it, so what
 * it says of a later one is no evidence. The owner takes a move before it
 * answers and the link keeps that order, so a list after the answer already
 * counts the move, whatever it shows: a crowded link may have dropped the
 * list that showed it.
 */
export function unsettledMoves(moves: readonly CardMove[], listed: readonly Card[]): CardMove[] {
  const waiting = new Set<string>();
  return moves.filter(({ intent, state }) => {
    const settled = state === "accepted" || cardEvidence(intent, listed) !== "lacks";
    if (settled && !waiting.has(intent.card)) return false;
    waiting.add(intent.card);
    return true;
  });
}

/**
 * The cards this window holds something for: those it draws, and those moved
 * away here and not settled yet, whose words, picks and place wait in case
 * the owner refuses the move.
 */
export function heldCardIds(s: Pick<ShellState, "cards" | "cardMoves">): Set<string> {
  return new Set([
    ...s.cards.map((card) => card.id),
    ...s.cardMoves.map((move) => move.intent.card),
  ]);
}

/** Draws the moves at once, in one change of the stack. */
export function drawMoves(get: ShellGet, set: ShellSet, intents: readonly CardMoveIntent[]): void {
  set((s) => ({
    cardMoves: [...s.cardMoves, ...intents.map((intent) => ({ intent, state: "sent" as const }))],
    // A card put aside shows no reason, so one it was put back with waits for this opening.
    cardActionErrors: intents.reduce(
      (errors, intent) => (intent.kind === "bringBack" ? errors : withoutKey(errors, intent.card)),
      s.cardActionErrors,
    ),
  }));
  get().applyCards(get().cards, "window");
}

/**
 * Sends a drawn move and settles it by the answer. False when the owner
 * refused it, which takes it back with the owner's words on the card, or
 * when the link dropped before the answer (`takeBackLostMoves`).
 */
export async function confirmMove(
  get: ShellGet,
  set: ShellSet,
  intent: CardMoveIntent,
  send: () => Promise<unknown>,
): Promise<boolean> {
  const pressedOn = get().thisMac;
  try {
    await send();
  } catch (caught) {
    const words = caught instanceof Error ? caught.message : String(caught);
    if (words === ANSWER_LOST) {
      set((s) => ({
        cardMoves: s.cardMoves.map((move) =>
          move.intent === intent ? { intent, state: "lost" } : move,
        ),
      }));
      // The link asks a home that came back what became of a Got it, so its loss is told after
      // the return that settled the others.
      if (linkCameBack(pressedOn, get().thisMac)) void takeBackLostMoves(get, set).catch(() => {});
    } else {
      letGo(get, set, [intent]);
      set((s) => ({ cardActionErrors: { ...s.cardActionErrors, [intent.card]: words } }));
    }
    return false;
  }
  // The list that shows it usually came first and settled it. A crowded link may bring a newer one later.
  if (!get().cardMoves.some((move) => move.intent === intent)) return true;
  set((s) => ({
    cardMoves: s.cardMoves.map((move) =>
      move.intent === intent ? { intent, state: "accepted" } : move,
    ),
  }));
  setTimeout(() => letGo(get, set, [intent]), ACCEPTED_MOVE_WAIT_MS);
  return true;
}

export function moveCard(
  get: ShellGet,
  set: ShellSet,
  intent: CardMoveIntent,
  send: () => Promise<unknown>,
): Promise<boolean> {
  drawMoves(get, set, [intent]);
  return confirmMove(get, set, intent, send);
}

/**
 * Reads the cards once the link is back and settles each move whose answer
 * it lost: the list shows it done, or takes it back and says why. The
 * return may replay pushes from before the press and reads no cards itself,
 * so without this read such a move would stay drawn.
 */
export async function takeBackLostMoves(get: ShellGet, set: ShellSet): Promise<void> {
  if (!get().cardMoves.some((move) => move.state === "lost")) return;
  await readCardsAgain(get, (listed) => {
    // Every loss known by now is of a request older than this link, so this list counts it too.
    const lost = get().cardMoves.filter((move) => move.state === "lost");
    // A card's last lost move is where it was left, so only that one is missed.
    const last = new Map(lost.map(({ intent }) => [intent.card, intent]));
    const words = Object.fromEntries(
      [...last.values()]
        .filter((intent) => cardEvidence(intent, listed) === "lacks")
        .map((intent) => [intent.card, m.cardMoveLost()]),
    );
    letGo(
      get,
      set,
      lost.map((move) => move.intent),
    );
    set((s) => ({ cardActionErrors: { ...s.cardActionErrors, ...words } }));
  });
}

/** Stops drawing the moves still held among `intents`: their cards stand as the owner's last list says. */
function letGo(get: ShellGet, set: ShellSet, intents: readonly CardMoveIntent[]): void {
  const left = get().cardMoves.filter((move) => !intents.includes(move.intent));
  if (left.length === get().cardMoves.length) return;
  set({ cardMoves: left });
  // Redrawn, never settled: that list predates the moves still waiting.
  get().applyCards(get().ownedCards, "window");
}
