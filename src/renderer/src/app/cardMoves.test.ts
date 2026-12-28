import { cardCornerOf } from "@shared/cardLeave";
import type { Card } from "@shared/cards";
import { ANSWER_LOST } from "@shared/connection";
import type { ThisMac } from "@shared/devices";
import { endedCornerOf, endedLineOf } from "@shared/endedCard";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCEPTED_MOVE_WAIT_MS } from "./cardMoves";
import { stackOf } from "./stack";
import { useShellStore } from "./store";
import { card, DECIDE, resetShell, settle } from "./storeTestKit";

// Issue #2441: "Minimise and Close move the card at once, then confirm with
// the home afterwards", settled as the shared intent table says
// (src/shared/intents.ts, "How an intent settles").

const state = () => useShellStore.getState();
const stage = () => stackOf(state()).map((entry) => entry.id);

const CHOICE = card({
  id: "choice",
  status: "ready",
  title: "Pick a chart for the harbour report",
  actions: DECIDE,
  lifecycleId: "choice-1",
  offerId: "offer-1",
  corner: cardCornerOf("decision"),
});
const NOTE = card({
  id: "note",
  status: "ready",
  title: "The harbour report is ready",
  lifecycleId: "note-1",
  offerId: "offer-1",
  corner: cardCornerOf("note"),
});
const ENDED = card({
  id: "ended",
  status: "ready",
  title: "Start the tide table",
  lifecycleId: "ended-1",
  offerId: "offer-1",
  corner: endedCornerOf(),
  ended: { by: "crewmate", at: 3, ...endedLineOf("crewmate", "the ask changed") },
});

const viewing = (linkBack: number): ThisMac => ({
  role: "view",
  name: "Studio",
  address: "studio.local",
  joinedAt: 1_000,
  contact: "in-reach",
  readOnly: null,
  heardAt: 2_000,
  caughtUp: 0,
  linkBack,
});

/** What the window asks again at each return of the link, each answering as the core does. */
const returnReads = () => ({
  releaseNotes: { list: async () => null },
  devices: { shown: async () => ({ shown: true }) },
  secrets: { shown: async () => ({ shown: true }) },
  voice: { callShown: async () => ({ shown: true }) },
  tasks: { board: async () => ({ seq: 1, at: 1, projects: [], tasks: [], links: [] }) },
});

/** The home's side of the card requests: every one waits until the test answers it. */
function farHome(list: () => Card[] | Promise<Card[]> = () => state().ownedCards) {
  const waiting: { answer: (value?: unknown) => void; refuse: (words: string) => void }[] = [];
  const ask = () =>
    new Promise((resolve, reject) => {
      waiting.push({ answer: resolve, refuse: (words) => reject(new Error(words)) });
    });
  const cards = {
    close: vi.fn(ask),
    minimize: vi.fn(ask),
    noteDone: vi.fn(ask),
    list: vi.fn(async () => list()),
  };
  vi.stubGlobal("window", { infinitary: { cards, ...returnReads() } });
  return {
    cards,
    answer: async () => {
      waiting.shift()?.answer({ ok: true });
      await settle();
    },
    refuse: async (words: string) => {
      waiting.shift()?.refuse(words);
      await settle();
    },
  };
}

beforeEach(() => useShellStore.setState({ thisMac: viewing(0) }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetShell();
});

describe("a card moved before the home answers", () => {
  it.each([
    ["minimise", CHOICE, () => state().closeCard("choice", CHOICE), { minimized: true } as const],
    ["Close on an ended card", ENDED, () => state().closeCard("ended", ENDED), null],
    ["Got it on a note", NOTE, () => void state().pressNote("note", NOTE), null],
  ])(
    "%s takes it off the stage at the press, and an older list does not draw it again",
    async (_press, pressed, press, after) => {
      const home = farHome();
      const other = card({ id: "other", status: "ready" });
      state().applyCards([pressed, other]);

      press();
      expect(stage()).toEqual(["other"]);
      state().applyCards([pressed, other]);
      expect(stage()).toEqual(["other"]);

      const owned = after ? [{ ...pressed, ...after }, other] : [other];
      state().applyCards(owned);
      await home.answer();
      expect(state().cards).toEqual(owned);
      expect(state().cardMoves).toEqual([]);
    },
  );

  it("a refused Got it brings the card back with the home's words, and its field's words still in it", async () => {
    const home = farHome();
    state().applyCards([NOTE]);
    state().setReplyDraft("note", "Send it to the harbour office too");

    void state().pressNote("note", NOTE);
    expect(stage()).toEqual([]);
    await home.refuse("This card changed while you were away.");

    expect(stage()).toEqual(["note"]);
    expect(state().cardActionErrors).toEqual({ note: "This card changed while you were away." });
    expect(state().replyDrafts.note).toBe("Send it to the harbour office too");
  });

  // docs/view.md, "A card moves at the press": a card put back aside keeps its reason.
  it("a refused bring back puts the card aside again and says why once it is next brought back", async () => {
    const home = farHome();
    state().applyCards([{ ...CHOICE, minimized: true }]);
    state().focusCard("choice");
    await home.refuse("This card changed while you were away.");
    expect(stage()).toEqual([]);

    state().focusCard("choice");
    expect(stage()).toEqual(["choice"]);
    expect(state().cardActionErrors).toEqual({ choice: "This card changed while you were away." });
  });

  // Found by the check of every order below: the list the window held said
  // "on the stage", which is where the refused press left it, not an answer.
  it("a refused put aside leaves the bring back pressed after it drawn", async () => {
    const home = farHome();
    state().applyCards([CHOICE]);
    state().closeCard("choice", CHOICE);
    state().focusCard("choice");
    await home.refuse("Not now.");
    // Another device put it aside before the home heard this window's bring back.
    state().applyCards([{ ...CHOICE, minimized: true }]);
    expect(stage()).toEqual(["choice"]);
  });

  // Found by the check of every order below, run once at seven events: a
  // crowded link dropped the list that showed the card back on the stage.
  it("a bring back the home took ends at the next list, where another device put it aside again", async () => {
    // The window's own read after the answer is still on its way.
    const home = farHome(() => new Promise(() => {}));
    const aside = { ...CHOICE, minimized: true as const };
    state().applyCards([aside]);
    state().focusCard("choice");
    await home.answer();
    expect(stage()).toEqual(["choice"]);
    state().applyCards([aside]);
    expect(stage()).toEqual([]);
  });

  it("a card its author revised meanwhile is shown in its new version", () => {
    farHome();
    state().applyCards([CHOICE]);
    state().closeCard("choice", CHOICE);
    const revised = { ...CHOICE, title: "Pick a chart, now with tides", offerId: "offer-2" };
    state().applyCards([revised]);
    expect(stackOf(state()).map((entry) => entry.title)).toEqual(["Pick a chart, now with tides"]);
  });

  it.each([
    [
      "never reached the home",
      [CHOICE],
      ["choice"],
      { choice: "The connection dropped, so your change to this card was not made." },
    ],
    ["reached the home", [{ ...CHOICE, minimized: true as const }], [], {}],
  ])(
    "a link that dropped before the answer keeps the card away until its return, when the press %s",
    async (_case, listed, shown, errors) => {
      const home = farHome(() => listed);
      state().applyCards([CHOICE]);
      state().closeCard("choice", CHOICE);
      await home.refuse(ANSWER_LOST);
      expect(stage()).toEqual([]);
      expect(home.cards.list).not.toHaveBeenCalled();

      state().applyThisMac(viewing(1));
      await settle();
      expect(stage()).toEqual(shown);
      expect(state().cardActionErrors).toEqual(errors);
      expect(home.cards.close).toHaveBeenCalledTimes(1);
    },
  );

  // docs/connection.md, "A message whose answer was lost": the link asks a home that came back
  // what became of a Got it, so the window hears that it never arrived after the return.
  it("a Got it that never arrived, told once the link is back, brings its note back and says why", async () => {
    const home = farHome(() => [NOTE]);
    state().applyCards([NOTE]);
    void state().pressNote("note", NOTE);
    state().applyThisMac(viewing(1));
    await settle();
    expect(stage()).toEqual([]);

    await home.refuse(ANSWER_LOST);
    expect(stage()).toEqual(["note"]);
    expect(state().cardActionErrors).toEqual({
      note: "The connection dropped, so your change to this card was not made.",
    });
    expect(home.cards.noteDone).toHaveBeenCalledTimes(1);
  });

  // Each loss told after the return reads the cards for itself, so two reads are out together.
  it("a note pressed again after its lost Got it is not said to be lost a second time", async () => {
    const TIDES = { ...NOTE, id: "tides", title: "The tide table is ready" };
    const reads: ((listed: Card[]) => void)[] = [];
    const home = farHome(() => new Promise((resolve) => reads.push(resolve)));
    state().applyCards([NOTE, TIDES]);
    void state().pressNote("note", NOTE);
    void state().pressNote("tides", TIDES);
    state().applyThisMac(viewing(1));
    await home.refuse(ANSWER_LOST);
    await home.refuse(ANSWER_LOST);

    reads.shift()?.([NOTE, TIDES]);
    await settle();
    expect(stage()).toEqual(["note", "tides"]);
    void state().pressNote("note", NOTE);
    reads.shift()?.([NOTE, TIDES]);
    await settle();
    expect(stage()).toEqual(["tides"]);
    expect(state().cardActionErrors).toEqual({
      tides: "The connection dropped, so your change to this card was not made.",
    });
  });

  it("an accepted move no list ever follows goes back after 15 seconds", async () => {
    vi.useFakeTimers();
    const home = farHome();
    state().applyCards([CHOICE]);
    state().closeCard("choice", CHOICE);
    await home.answer();
    await vi.advanceTimersByTimeAsync(ACCEPTED_MOVE_WAIT_MS - 1);
    expect(stage()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(stage()).toEqual(["choice"]);
    expect(state().cardActionErrors).toEqual({});
  });
});

/**
 * The rule every order of events must keep: a card stays drawn where the
 * captain last put it until the home shows what became of the press, refuses
 * it, changes the card, or is read again after a dropped link; and once no
 * press waits, or the link is up with nothing on its way, the window draws
 * exactly the home's list. A bring back names no version of the card, so after
 * a change the window may draw it either way until the home takes it.
 *
 * Every order of `EVENTS` events is run on the real store over a link that
 * keeps each side's order: the captain's presses, the home taking or refusing
 * the next one, the card's author revising it, another device putting it
 * aside, the next message arriving, and the link dropping and coming back.
 * A crowded link sends only the newest list still waiting (docs/connection.md,
 * "Pacing and liveness"), so an answer can come before the list that shows it.
 * A Got it cut off by a drop is either lost at once, or asked about at the
 * return (docs/connection.md, "A message whose answer was lost"): the window
 * then hears its answer, or that it is lost, only after the return.
 */
describe("every order of presses, answers, lists and drops", () => {
  const EVENTS = 6;
  type Place = "stage" | "aside" | "closed";
  /** `waits` until something told the window what became of it; `lost` once its answer can no longer come. */
  type Press = { to: Place; offer: string; waits: boolean; changed: boolean; lost: boolean };
  type Ask = { press?: Press; done: (value: unknown) => void; fail: (error: Error) => void };
  /** What the home sent: its list, with the presses it had taken by then, or an answer. */
  type Message = {
    list?: Card[];
    taken: readonly Press[];
    answers?: Ask;
    refused?: boolean;
    /** The home cannot say what became of the press. */
    missed?: boolean;
  };

  const findNote = (cards: readonly Card[]) => cards.find((entry) => entry.id === "note");
  const placeIn = (cards: readonly Card[]): Place => {
    const found = findNote(cards);
    return !found ? "closed" : found.minimized ? "aside" : "stage";
  };

  /** Runs one order; `pick` chooses among the events possible at each step. */
  async function run(crowded: boolean, pick: (choices: number) => number): Promise<void> {
    let owned: Card[] = [NOTE];
    let listed = owned;
    let link = 0;
    let down = false;
    let asked: Ask[] = [];
    let sent: Message[] = [];
    /** What the home answers at the return about the Got its a drop cut off. */
    let unsure: Message[] = [];
    const presses: Press[] = [];
    const taken: Press[] = [];
    const trail: string[] = [];

    const ask = (press?: Press) =>
      new Promise((done, fail) => {
        asked.push({ ...(press ? { press } : {}), done, fail });
      });
    const asksLast = () => ask(presses.at(-1));
    vi.stubGlobal("window", {
      infinitary: {
        ...returnReads(),
        cards: { close: asksLast, minimize: asksLast, noteDone: asksLast, list: () => ask() },
      },
    });
    resetShell();
    state().applyThisMac(viewing(0));
    state().applyCards(owned);

    const change = (next: Card[]) => {
      owned = next;
      if (crowded) sent = sent.filter((message) => message.answers);
      sent.push({ list: owned, taken: [...taken] });
    };
    const put = (to: Place) =>
      to === "closed"
        ? []
        : owned.map(({ minimized: _was, ...rest }) =>
            to === "aside" ? { ...rest, minimized: true as const } : rest,
          );
    const press = (to: Place, act: (drawn: Card) => unknown) => () => {
      const drawn = findNote(state().cards) as Card;
      presses.push({
        to,
        offer: drawn.offerId as string,
        waits: true,
        changed: false,
        lost: false,
      });
      act(drawn);
    };
    const missing = (answers: Ask | undefined): Message => ({
      taken: [],
      ...(answers ? { answers } : {}),
      missed: true,
    });
    const arrive = ({ list, taken: shown, answers, refused, missed }: Message) => {
      if (list) {
        listed = list;
        const offer = findNote(list)?.offerId;
        for (const entry of presses) {
          entry.changed ||= offer !== entry.offer;
          if (
            shown.includes(entry) ||
            !offer ||
            (entry.to !== "stage" && entry.changed) ||
            // The list read again at the return says how a lost press ended.
            (answers && entry.lost)
          )
            entry.waits = false;
        }
      }
      if (refused && answers?.press) answers.press.waits = false;
      if (missed && answers?.press) answers.press.lost = true;
      if (missed) answers?.fail(new Error(ANSWER_LOST));
      else if (refused) answers?.fail(new Error("Not now."));
      else if (answers) answers.done(list ?? { ok: true });
      else if (list) state().applyCards(list);
    };

    for (let step = 0; step < EVENTS; step += 1) {
      const place = placeIn(state().cards);
      const next = asked[0];
      const events: [name: string, happens: () => void][] = [];
      const comesBack = () => {
        down = false;
        link += 1;
        sent.push(...unsure);
        unsure = [];
        state().applyThisMac(viewing(link));
      };
      const drops = (asksLater: boolean) => () => {
        down = true;
        // Requests and answers on the way are gone; the return replays the lists.
        const cut = [...sent.filter((message) => message.answers), ...asked.map(missing)];
        sent = sent.filter((message) => !message.answers);
        asked = [];
        const later = cut.filter(({ answers }) => asksLater && answers?.press?.to === "closed");
        unsure = later;
        for (const message of cut) if (!later.includes(message)) arrive(missing(message.answers));
      };
      if (down) {
        events.push(["the link returns", comesBack]);
        if (unsure.some((message) => !message.missed))
          events.push([
            "the link returns to a home that started again",
            () => {
              unsure = unsure.map((message) => missing(message.answers));
              comesBack();
            },
          ]);
      } else {
        if (place === "stage")
          events.push(
            ["put aside", press("aside", (drawn) => state().closeCard("note", drawn))],
            ["Got it", press("closed", (drawn) => state().pressNote("note", drawn))],
          );
        if (place === "aside")
          events.push(["bring back", press("stage", () => state().focusCard("note"))]);
        if (next)
          events.push([
            "the home answers",
            () => {
              asked.shift();
              if (!next.press) {
                sent.push({ list: owned, taken: [...taken], answers: next });
                return;
              }
              // As the core does: the list goes out before the answer.
              taken.push(next.press);
              change(put(next.press.to));
              sent.push({ taken: [], answers: next });
            },
          ]);
        if (next?.press)
          events.push([
            "the home refuses",
            () => {
              asked.shift();
              sent.push({ taken: [], answers: next, refused: true });
            },
          ]);
        if (sent.length > 0) events.push(["it arrives", () => arrive(sent.shift() as Message)]);
        const cutOff = [...asked, ...sent.flatMap(({ answers }) => answers ?? [])];
        if (cutOff.length > 0) events.push(["the link drops", drops(false)]);
        if (cutOff.some(({ press: cut }) => cut?.to === "closed"))
          events.push(["the link drops, to ask about its Got it", drops(true)]);
      }
      if (owned.length > 0)
        events.push(
          [
            "its author revises it",
            () => change(put("stage").map((was) => ({ ...was, offerId: `${was.offerId}+` }))),
          ],
          ["another device puts it aside", () => change(put("aside"))],
        );

      // Closed, and every message arrived: this order is over.
      if (events.length === 0) return;
      const [name, happens] = events[pick(events.length)] as (typeof events)[number];
      trail.push(name);
      happens();
      await settle();
      const order = trail.join(", ");
      const last = presses.at(-1);
      // Nothing is left to tell the window more, so a press that still waits would wait for ever.
      if (!down && asked.length + sent.length + unsure.length === 0)
        expect(state().cards, `as the home holds it, nothing on its way: ${order}`).toEqual(owned);
      else if (!presses.some((entry) => entry.waits))
        expect(state().cards, `as the home lists it: ${order}`).toEqual(listed);
      else if (last?.waits && !(last.changed && placeIn(state().cards) === placeIn(listed)))
        expect(placeIn(state().cards), `where it was put: ${order}`).toBe(last.to);
    }
  }

  it.each([
    ["every list", false],
    ["only the newest list waiting", true],
  ])(
    `keeps the card where it was put, then as the home lists it, in every order of ${EVENTS} events, over a link that sends %s`,
    async (_link, crowded) => {
      // Each step's choice and how many it had, counted up like an odometer.
      const path: { at: number; of: number }[] = [];
      do {
        let step = 0;
        await run(crowded, (of) => {
          const at = path[step]?.at ?? 0;
          path[step] = { at, of };
          step += 1;
          return at;
        });
        while ((path.at(-1)?.at ?? 0) + 1 >= (path.at(-1)?.of ?? Number.POSITIVE_INFINITY))
          path.pop();
        const turn = path.at(-1);
        if (turn) turn.at += 1;
      } while (path.length > 0);
    },
    60_000,
  );
});
