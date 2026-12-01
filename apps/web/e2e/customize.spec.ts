import { expect, test, type Page } from "@playwright/test";

import { noTour } from "./helpers";

/**
 * A trader can change one checkpoint and see the effect in the preview
 * within three interactions, and an unsafe change is explained with a
 * one-click fix.
 */

const editor = (page: Page) => page.getByRole("dialog", { name: "Your leverage curve" });
const sentences = (page: Page) =>
  editor(page).getByRole("list", { name: "What this curve does" }).innerText();

test.beforeEach(async ({ page }) => {
  await noTour(page);
  await page.goto("/trade");
  await page.getByRole("textbox", { name: "Amount" }).fill("100");
  await expect(page.getByTestId("worst-case")).toContainText("$");
});

test("move a checkpoint and the preview follows (2 interactions)", async ({ page }) => {
  let interactions = 0;
  interactions++;
  await page.getByRole("button", { name: "Customize" }).click();
  const level = editor(page).getByRole("slider").first();
  const before = await level.getAttribute("aria-valuetext");
  const textBefore = await sentences(page);

  // Drag the first level along the price axis.
  interactions++;
  const box = (await level.locator("circle").last().boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 30, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();

  await expect(level).not.toHaveAttribute("aria-valuetext", before!);
  expect(await sentences(page)).not.toBe(textBefore);
  expect(interactions).toBeLessThanOrEqual(3);
});

test("change a zone's leverage and the preview follows (3 interactions)", async ({ page }) => {
  let interactions = 0;
  interactions++;
  await page.getByRole("button", { name: "Customize" }).click();
  const textBefore = await sentences(page);

  // Tap a protection zone (one below the starting zone).
  const zones = editor(page).locator("rect", { has: page.locator("title") });
  const titles = await zones.locator("title").allInnerTexts();
  const target = titles.findIndex((t, i) => i > 0 && t !== titles[i - 1]);
  interactions++;
  await zones.nth(Math.max(0, target - 1)).click({ force: true });
  const shown = await editor(page).locator("output").innerText();

  interactions++;
  await editor(page).getByRole("button", { name: "Less leverage" }).click();
  await expect(editor(page).locator("output")).not.toHaveText(shown);
  expect(await sentences(page)).not.toBe(textBefore);
  expect(interactions).toBeLessThanOrEqual(3);

  await editor(page).getByRole("button", { name: "Use this curve" }).click();
  await expect(page.getByRole("radio", { name: /Balanced/ })).toHaveAttribute(
    "aria-checked",
    "false",
  );
});

test("an unsafe zone is explained with a one-click safe multiplier", async ({ page }) => {
  await page.getByRole("button", { name: "Customize" }).click();
  await expect(editor(page).getByText("Every zone passes the liquidation check.")).toBeVisible();
  // Push the starting zone far past what the stop allows.
  for (let i = 0; i < 30; i++) {
    await editor(page).getByRole("button", { name: "More leverage" }).click();
    if (await editor(page).getByRole("alert").isVisible()) break;
  }
  const alert = editor(page).getByRole("alert");
  await expect(alert).toBeVisible();
  await expect(
    editor(page).getByRole("button", { name: "Fix the curve to use it" }),
  ).toBeDisabled();
  const fix = alert.getByRole("button");
  await expect(fix).toHaveText(/\d/);
  await fix.click();
  await expect(editor(page).getByText("Every zone passes the liquidation check.")).toBeVisible();
  await expect(editor(page).getByRole("button", { name: "Use this curve" })).toBeEnabled();
});
