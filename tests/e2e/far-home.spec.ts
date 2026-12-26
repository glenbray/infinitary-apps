import { expect, type Page, test } from "@playwright/test";
import { CardStore } from "../../src/core/storage/cardStore";
import { openDatabase } from "../../src/core/storage/db";
import { seedTask } from "../../src/core/tasks/seedTask";
import { TaskService } from "../../src/core/tasks/taskService";
import { buildPairingLink, parsePairingLink } from "../../src/shared/devices";
import { scratchDir } from "../helpers/scratchDirs";
import { slowLink } from "../helpers/slowLink";
import { type LaunchedApp, launchApp } from "./launch";
import { expandDock, expectRecordBody, nowRow, openGroup, pressRow, recordCard } from "./rails";
import { cardLeave, noteDone, pagerAt, showCard, shownCard } from "./stack";

/**
 * Issue #2441, "Window clicks wait for the home, so the app feels slow when it
 * is far away": a window controlling another computer moves a card at the
 * press, then confirms with the home. The link stops carrying the home's bytes
 * down before each press, so whatever the window then shows it shows without
 * the home's answer, on a machine of any speed.
 */

const DECISION = "Pick the berth for the survey boat";
const NOTE = "Soundings filed for the outer channel";
const LAST = "Name the new harbour light";
const FAST = 64 * 1024 * 1024;

function seedHome() {
  const dir = scratchDir("infinitary-far-home-");
  const db = openDatabase(dir);
  const tasks = new TaskService({ db, strict: true });
  const { key } = seedTask(tasks, { id: "berth", title: "Berth the survey boat", status: "idle" });
  const { key: plainKey } = seedTask(tasks, {
    id: "door",
    title: "Repaint the harbour office door",
    status: "queued",
    startPolicy: "on-request",
  });
  const store = new CardStore(db);
  const now = Date.now();
  const card = (id: string, title: string, priority: number, taskId?: string) => ({
    id,
    title,
    priority,
    author: "firstmate" as const,
    meta: "First mate",
    status: "ready" as const,
    createdAt: now,
    body: "<p>The tide turns at noon, so the boat waits off the outer mark until then.</p>",
    actions:
      id === "note" ? [] : [{ id: "north", label: "Use the north quay", default: true as const }],
    ...(taskId ? { taskId } : {}),
  });
  store.upsert(card("decision", DECISION, 90, "berth"));
  store.upsert(card("note", NOTE, 50));
  store.upsert(card("last", LAST, 10));
  db.close();
  return { dir, key, plainKey };
}

/** The cards the home itself lists, and which of them it holds put aside. */
const onHome = (home: LaunchedApp) =>
  home.page.evaluate(async () =>
    Object.fromEntries(
      (await window.infinitary.cards.list()).map((card) => [card.id, card.minimized === true]),
    ),
  );

/** The home's cards as the window reads them over the link: nothing while the link is stopped. */
const readHere = (page: Page) =>
  page.evaluate(async () =>
    (await window.infinitary.cards.list().catch(() => [])).map((card) => card.id).sort(),
  );

const inReach = (page: Page) =>
  expect(page.locator("[data-remote-control]")).toHaveAttribute("data-freshness", "live", {
    timeout: 60_000,
  });

test("a window far from its home moves a card at the press, and keeps it where the home has it", async () => {
  const { dir, key, plainKey } = seedHome();
  const opened: LaunchedApp[] = [];
  let link: Awaited<ReturnType<typeof slowLink>> | undefined;
  try {
    const home = await launchApp({
      userDataDir: dir,
      withMockProvider: true,
      env: { INFINITARY_DEVICE_NAME: "Harbour" },
    });
    opened.push(home);
    const invite = await home.page.evaluate(() =>
      window.infinitary.devices.invite({ kind: "mac" }),
    );
    // `also` names the home's other addresses, which would pass the slowed link by.
    const { also: _also, ...invited } = parsePairingLink(invite.link);
    const slowed = await slowLink(invited.at, FAST);
    link = slowed;
    const far = await launchApp({ env: { INFINITARY_DEVICE_NAME: "Outpost" } });
    opened.push(far);
    const { page } = far;
    // Joining starts the window over, so its answer may never return to this page.
    await page.evaluate(
      (text) => void window.infinitary.devices.join(text),
      buildPairingLink({ ...invited, at: slowed.at }),
    );
    await inReach(page);
    await expandDock(page, "now");
    await nowRow(page, key).waitFor({ state: "attached" });

    await test.step("the minus puts a card aside with the home's answer still on its way", async () => {
      await showCard(page, DECISION);
      slowed.slowTo(0);
      await cardLeave(page).click();
      await expect(shownCard(page, NOTE)).toBeVisible();
      await expect.poll(() => onHome(home)).toMatchObject({ decision: true });
      slowed.slowTo(FAST);
      await expect.poll(() => readHere(page)).toEqual(["decision", "last", "note"]);
      await expect(shownCard(page, NOTE)).toBeVisible();
    });

    await test.step("its task's row brings it back and shows it the same way", async () => {
      slowed.slowTo(0);
      await pressRow(page, key);
      await expect(shownCard(page, DECISION)).toBeVisible();
      await expect.poll(() => onHome(home)).toMatchObject({ decision: false });
      slowed.slowTo(FAST);
      await expect.poll(() => readHere(page)).toEqual(["decision", "last", "note"]);
      await expect(shownCard(page, DECISION)).toBeVisible();
    });

    await test.step("Got it takes a note away, and it stays away when the link drops with the answer", async () => {
      await showCard(page, NOTE);
      slowed.slowTo(0);
      await noteDone(page).click();
      await expect(shownCard(page, LAST)).toBeVisible();
      await expect.poll(async () => Object.keys(await onHome(home))).not.toContain("note");
      slowed.drop();
      slowed.slowTo(FAST);
      await expect.poll(() => readHere(page)).toEqual(["decision", "last"]);
      await inReach(page);
      await expect(shownCard(page, LAST)).toBeVisible();
      await expect(pagerAt(page, 2, 2)).toBeVisible();
    });

    await test.step("a task with no card lights its row at the press, and its record waits for the home's facts", async () => {
      await openGroup(page, "backlog");
      slowed.slowTo(0);
      await pressRow(page, plainKey);
      await expect(nowRow(page, plainKey)).toHaveAttribute("data-now-selected", "");
      await expect(recordCard(page)).toHaveCount(0);
      await expect(shownCard(page, LAST)).toBeVisible();
      slowed.slowTo(FAST);
      await expectRecordBody(page);
    });
  } finally {
    for (const app of opened.reverse()) await app.close();
    await link?.close();
  }
});
