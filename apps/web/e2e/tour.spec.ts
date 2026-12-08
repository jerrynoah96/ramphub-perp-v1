import { expect, test } from "@playwright/test";

test("first-run tour explains protection, the stop-loss, what you keep and where to change it, then stays away", async ({
  page,
}) => {
  await page.goto("/trade");
  const tour = page.getByRole("dialog", { name: "How protection works" });
  await expect(tour).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Next" }).click();
  await expect(page.getByRole("dialog", { name: "Your stop-loss" })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Next" }).click();
  await expect(page.getByRole("dialog", { name: "What you keep" })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Next" }).click();
  await expect(page.getByRole("dialog", { name: "Make it yours" })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Got it" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole("textbox", { name: "Amount" })).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // It can be taken again on demand.
  await page.getByRole("button", { name: "New here? Take the tour" }).click();
  await expect(page.getByRole("dialog", { name: "How protection works" })).toBeVisible();
});

test("the tour can be skipped in one click", async ({ page }) => {
  await page.goto("/trade");
  await page.getByRole("button", { name: "Skip tour" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Amount" })).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("the curve editor explains itself the first time it opens", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("bp-tour-done", "1"));
  await page.goto("/trade");
  await page.getByRole("button", { name: "Customize" }).click();
  const editor = page.getByRole("dialog", { name: "Your leverage curve" });
  const steps = [
    "Reading the curve",
    "Moving a level",
    "Setting a zone's leverage",
    "Adding a level",
    "In plain words",
  ];
  for (const [i, title] of steps.entries()) {
    const step = editor.getByRole("dialog", { name: title });
    await expect(step).toBeVisible();
    await expect(step).toBeInViewport();
    await step.getByRole("button", { name: i === steps.length - 1 ? "Got it" : "Next" }).click();
  }
  await expect(editor.getByRole("dialog")).toHaveCount(0);
  // The editor is still open and usable.
  await editor.getByRole("button", { name: "More leverage" }).click();

  // Not again on the next open, but it can be replayed.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Customize" }).click();
  await page.waitForTimeout(1_000);
  await expect(editor.getByRole("dialog")).toHaveCount(0);
  await editor.getByRole("button", { name: "How this works" }).click();
  await expect(editor.getByRole("dialog", { name: "Reading the curve" })).toBeVisible();
});
