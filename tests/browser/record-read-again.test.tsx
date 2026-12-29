import type { TaskDetail } from "@shared/tasks";
import type { ThisMac } from "@shared/thisMac";
import { beforeAll, expect, test } from "vitest";
import { userEvent } from "vitest/browser";
import { type FakeBridge, fakeBridge } from "./bridge";
import { seededHome, subscribed } from "./freshHome";
import { openSize, openWindow } from "./window";

/**
 * A task's record in a window whose first mate works on another computer.
 * One whose read the link refused
 * (issue #1487: its header read Loading for good, and a board push or
 * opening it again was the only way on). The header says the record could
 * not be read, with Try again, and the record comes by itself once the link
 * is back. One whose details are on their way is open already (issue #2441,
 * "opening tasks in the side panel, should not wait for a round trip").
 */

const controlling = (contact: "in-reach" | "lost", linkBack?: number): ThisMac => ({
  role: "view",
  name: "Mac mini",
  address: "192.168.1.20",
  joinedAt: Date.now() - 3_600_000,
  contact,
  readOnly: null,
  heardAt: Date.now(),
  caughtUp: 0,
  ...(linkBack ? { linkBack } : {}),
});

/** The record under test: one opened earlier stays in the page behind it. */
let opened = "";
const inRecord = <T extends HTMLElement>(slot: string) =>
  document.querySelector<T>(`[data-task-record="${opened}"] [data-record-${slot}]`);
const words = (slot: string) => inRecord(slot)?.textContent;
const tryAgain = () => inRecord<HTMLButtonElement>("read-again");

let bridge: FakeBridge;
/** Whether the link carries a record's read now, and how many it was asked. */
let carries = true;
let asked = 0;
/** Settles when the link brings the record reads it is carrying. */
let brought = Promise.resolve();
/** The tasks whose records the window asked for. */
const recordsAsked = new Set<unknown>();
/** The key the home gave a task. */
let keyOf: (taskId: string) => Promise<string>;

beforeAll(async () => {
  const home = subscribed(await seededHome());
  bridge = fakeBridge(home);
  const detailOf = home["inf:tasks:detail"];
  if (typeof detailOf !== "function") throw new Error("the seeded home answers its tasks' records");
  bridge.answer("inf:devices:this-mac", controlling("in-reach"));
  keyOf = async (taskId) => ((await detailOf(taskId)) as TaskDetail).key;
  bridge.answer("inf:tasks:detail", (...request) => {
    asked += 1;
    recordsAsked.add(request[0]);
    if (carries) return brought.then(() => detailOf(...request));
    return Promise.reject(new Error("The connection to the other Mac went mid-request."));
  });
  await openSize();
  await openWindow(bridge);
});

async function openRefused(taskId: string): Promise<void> {
  carries = false;
  opened = taskId;
  const { useShellStore } = await import("../../src/renderer/src/app/store");
  useShellStore.getState().openRecord(taskId);
  await expect.poll(() => words("unread")).toBe("This record could not be read.");
  expect(words("status")).toBe("Not loaded");
}

/** Reaches Try again with Tab, as a person with no pointer does, and presses it. */
async function pressFromKeyboard(): Promise<void> {
  for (let stops = 0; document.activeElement !== tryAgain(); stops += 1) {
    if (stops > 40) throw new Error("Tab never reached Try again");
    await userEvent.tab();
  }
  await userEvent.keyboard("{Enter}");
}

test("a refused record is read again by Try again, from the keyboard, as often as it is pressed", async () => {
  await openRefused("chart-harbour");

  const before = asked;
  document.querySelector<HTMLElement>("[data-stage]")?.focus();
  await pressFromKeyboard();
  await expect.poll(() => asked).toBeGreaterThan(before);
  // Refused again, it is pressed again from where the window put the focus the pending button lost.
  await expect.poll(() => tryAgain()?.disabled).toBe(false);
  expect(words("status")).toBe("Not loaded");

  carries = true;
  await pressFromKeyboard();
  await expect.poll(() => words("unread")).toBeUndefined();
  expect(words("title")).toBe("Chart the harbour");
  expect(tryAgain()).toBeNull();
});

test("a refused record is read by itself once the link is back, with nothing else changed", async () => {
  await openRefused("sound-channel");
  bridge.push("inf:devices:this-mac", controlling("lost"));

  carries = true;
  bridge.push("inf:devices:this-mac", controlling("in-reach", 1));
  await expect.poll(() => words("unread")).toBeUndefined();
  expect(words("title")).toBe("Sound the channel");
});

// Intent: INF-17245, an open page stops having whole records built that it does not show: a part's
// page shows its parent's key alone, which the part's own record carries.
test("a part's page names its parent without reading the parent's record", async () => {
  carries = true;
  opened = "mark-shoals";
  const { useShellStore } = await import("../../src/renderer/src/app/store");
  useShellStore.getState().openRecord(opened);
  await expect.poll(() => inRecord("fact=parent")?.textContent).toBe(await keyOf("survey-coast"));
  expect(recordsAsked).toContain("mark-shoals");
  expect(recordsAsked).not.toContain("survey-coast");
});

/** What the stage shows of the record under test: nothing until it is in sight. */
const drawn = () => {
  const entry = document.querySelector<HTMLElement>('[data-stage-entry="shown"]');
  const record = entry?.querySelector(`[data-task-record="${opened}"]`);
  if (!entry || !record || getComputedStyle(entry).opacity === "0") return "nothing";
  return record.querySelector("[data-record-skeleton]") ? "a skeleton" : "its details";
};

/**
 * Which came first since the marks were cleared: a record that was ready is
 * `stage:drawn` and then `stage:visible`, and one the stage only stopped
 * waiting for is visible undrawn (docs/renderer.md, "Timing marks").
 */
const FIRST = ["stage:drawn", "stage:visible"];
const cameFirst = () =>
  performance.getEntriesByType("mark").find(({ name }) => FIRST.includes(name))?.name;
const openAnew = async () => {
  for (const name of FIRST) performance.clearMarks(name);
  const { useShellStore } = await import("../../src/renderer/src/app/store");
  useShellStore.getState().openRecord(opened);
};

test("a record opens before its details arrive, with what the Tasks list says of the task", async () => {
  carries = true;
  let bring = () => {};
  brought = new Promise((resolve) => {
    bring = resolve;
  });
  opened = "survey-coast";
  await openAnew();
  await expect.poll(drawn).toBe("a skeleton");
  expect(cameFirst()).toBe("stage:drawn");
  expect(words("title")).toBe("Survey the coast");
  expect(words("key")).toBe(await keyOf(opened));
  expect(words("status")).toBe("Starting");

  bring();
  await expect.poll(() => words("goal")).toContain("Chart the coast from the cape.");
  expect(drawn()).toBe("its details");
});

// Intent: #3286's review, "a record whose details never come, since the connection dropped: it must
// say so, and not stay a placeholder".
test("a record whose link goes while its details are on their way says so, and keeps its name", async () => {
  carries = true;
  let drop = () => {};
  brought = new Promise((_, reject) => {
    drop = () => reject(new Error("The connection to the other Mac went mid-request."));
  });
  opened = "light-beacon";
  await openAnew();
  await expect.poll(drawn).toBe("a skeleton");

  drop();
  await expect.poll(() => words("unread")).toBe("This record could not be read.");
  expect(words("status")).toBe("Not loaded");
  expect(tryAgain()).not.toBeNull();
  expect(inRecord("skeleton")).toBeNull();
  expect(words("title")).toBe("Light the beacon");
  expect(words("key")).toBe(await keyOf(opened));
});

// Intent: INF-510, a record appears once, at the height it keeps. Its body's frame never draws
// under this bridge, so a record that waits for it is shown undrawn as the stage's hold ends.
test("a record whose details the window already holds waits for its body, unseen", async () => {
  carries = true;
  brought = Promise.resolve();
  opened = "chart-harbour";
  const { appReadExecutor } = await import("../../src/renderer/src/plugins/reads/appExecutor");
  // A pointer resting on the task's row reads its record this way.
  await new Promise<void>((resolve) => {
    appReadExecutor().subscribe(
      "tasks.detail",
      { id: opened },
      { onValue: () => resolve(), onError: () => {} },
    );
  });
  const { HOLD_LIMIT_MS } = await import("../../src/renderer/src/app/stage/CardLayer");
  await openAnew();
  await expect.poll(drawn, { timeout: HOLD_LIMIT_MS * 2 }).toBe("its details");
  expect(cameFirst()).toBe("stage:visible");
});
