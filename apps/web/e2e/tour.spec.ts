import { expect, test } from "@playwright/test";

test("first-run tour introduces the curve, the floor and the worst case, then stays away", async ({
  page,
}) => {
  await page.goto("/trade");
  const tour = page.getByRole("dialog", { name: "Your leverage curve" });
  await expect(tour).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Next" }).click();
  await expect(page.getByRole("dialog", { name: "The floor" })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Next" }).click();
  await expect(page.getByRole("dialog", { name: "The worst case" })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Got it" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole("textbox", { name: "Amount" })).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // It can be taken again on demand.
  await page.getByRole("button", { name: "New here? Take the tour" }).click();
  await expect(page.getByRole("dialog", { name: "Your leverage curve" })).toBeVisible();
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
