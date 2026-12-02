import { expect, test } from "@playwright/test";

/**
 * The replay: reached from the landing demo, it plays real Phoenix history
 * for a normal perp and Ramphub with pullback off and on, and ends on a
 * summary of each.
 */

test("replays real history for three accounts and summarises them", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: /Replay real SOL, BTC and ETH history/ }).click();
  await expect(page).toHaveURL(/\/replay$/);
  await expect(page.getByRole("heading", { name: "Replay", level: 1 })).toBeVisible();
  await expect(page.getByText(/Phoenix SOL-PERP 1h candles/)).toBeVisible({ timeout: 20_000 });

  const cards = page.getByRole("complementary", { name: "Replay settings" });
  for (const name of ["Normal perp", "Ramphub", "Ramphub + pullback"]) {
    await expect(cards.getByText(name, { exact: true })).toBeVisible();
  }
  // Every account starts with the same $100, less the opening fee.
  await expect(cards.getByText("$99.", { exact: false }).first()).toBeVisible();

  await page.getByRole("radio", { name: "16x" }).click();
  await page.getByRole("button", { name: "Play" }).click();
  // The end shows each account's summary and offers to play again.
  await expect(page.getByRole("button", { name: "Replay" })).toBeVisible({ timeout: 60_000 });
  await expect(cards.getByText("Worst dip")).toHaveCount(3);
  await expect(cards.getByText("Fees")).toHaveCount(3);

  // Another market and a short replay from the start again.
  await page.getByRole("radio", { name: "BTC" }).click();
  await expect(page.getByText(/BTC-PERP 1h candles/)).toBeVisible({ timeout: 20_000 });
  await page.getByRole("radio", { name: "Short" }).click();
  await expect(page.getByRole("button", { name: "Play" })).toBeVisible();
  await expect(cards.getByText("Worst dip")).toHaveCount(0);
});
