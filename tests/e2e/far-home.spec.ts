import { expect, test } from "@playwright/test";
import { CardStore } from "../../src/core/storage/cardStore";
import { openDatabase } from "../../src/core/storage/db";
import { seedTask } from "../../src/core/tasks/seedTask";
import { TaskService } from "../../src/core/tasks/taskService";
import { buildPairingLink, parsePairingLink } from "../../src/shared/devices";
import { scratchDir } from "../helpers/scratchDirs";
import { slowLink } from "../helpers/slowLink";
import { type LaunchedApp, launchApp } from "./launch";
import {
  atRest,
  expandDock,
  expectRecordBody,
  nowRow,
  openGroup,
  pressRow,
  recordCard,
} from "./rails";
import { shownCard, shownEntry } from "./stack";

/**
 * Issue #2441, "Window clicks wait for the home, so the app feels slow when it
 * is far away": "opening tasks in the side panel, should not wait for a round
 * trip before they respond". The link stops carrying the home's bytes down
 * before the press, so whatever the window then shows it shows without the
 * home's answer, on a machine of any speed. #3286's review: "the record grows
 * as its parts arrive, so nothing may move away under a press".
 */

const TITLE = "Repaint the harbour office door";
const NOTE = "Soundings filed for the outer channel";
const FAST = 64 * 1024 * 1024;
/** A record that was ready leaves these in this order (docs/renderer.md, "Timing marks"). */
const STAGE_MARKS = ["stage:drawn", "stage:visible"];

function seedHome() {
  const dir = scratchDir("infinitary-far-home-");
  const db = openDatabase(dir);
  const { key } = seedTask(new TaskService({ db, strict: true }), {
    id: "door",
    title: TITLE,
    goal: "Sand the old paint off the door and its frame, prime both, and give them two coats of the blue the harbour's boats wear, one dry day apart, before the spring tide brings the first visitors.",
    status: "queued",
    startPolicy: "on-request",
  });
  // Another card is in front, so the record opens at that card's height and grows from it.
  new CardStore(db).upsert({
    id: "note",
    title: NOTE,
    author: "firstmate",
    meta: "First mate",
    status: "ready",
    priority: 50,
    createdAt: Date.now(),
    body: "<p>The tide turns at noon, so the boat waits off the outer mark until then.</p>",
    actions: [],
  });
  db.close();
  return { dir, key };
}

test("a window far from its home opens a task's record at the press, and fills it in once the home answers", async () => {
  const { dir, key } = seedHome();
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
    await expect(page.locator("[data-remote-control]")).toHaveAttribute("data-freshness", "live", {
      timeout: 60_000,
    });
    await expandDock(page, "now");
    await openGroup(page, "backlog");
    await nowRow(page, key).waitFor();
    await expect(shownCard(page, NOTE)).toBeVisible();

    slowed.slowTo(0);
    await page.evaluate((marks) => {
      for (const mark of marks) performance.clearMarks(mark);
    }, STAGE_MARKS);
    await pressRow(page, key);
    await expect(nowRow(page, key)).toHaveAttribute("data-now-selected", "");
    await expect(shownEntry(page)).toHaveCSS("opacity", "1");
    expect(
      await page.evaluate(
        (marks) =>
          performance.getEntriesByType("mark").find(({ name }) => marks.includes(name))?.name,
        STAGE_MARKS,
      ),
      "the record is ready, not shown by the end of the stage's wait for it",
    ).toBe("stage:drawn");
    await expect(recordCard(page).locator("[data-record-title]")).toHaveText(TITLE);
    await expect(recordCard(page).locator("[data-record-skeleton]")).toBeVisible();

    const control = recordCard(page).locator("[data-record-key] [data-task-key]");
    await atRest(page, control);
    const at = await control.boundingBox();
    if (!at) throw new Error("the record's key is not on screen");
    await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
    await page.mouse.down();
    slowed.slowTo(FAST);
    await expectRecordBody(page);
    await expect(recordCard(page).locator("[data-record-skeleton]")).toHaveCount(0);
    await atRest(page, control);
    expect(await control.boundingBox(), "the pressed key stays under the pointer").toEqual(at);
    await page.mouse.up();
    // Let go, the card takes the height the press held back, about its own centre.
    await expect.poll(async () => (await control.boundingBox())?.y).toBeLessThan(at.y);
    // The card grew with its details: nothing of them is left past its edge.
    const body = recordCard(page).locator("[data-card-body]");
    await expect
      .poll(() => body.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeLessThanOrEqual(1);
  } finally {
    for (const app of opened.reverse()) await app.close();
    await link?.close();
  }
});
