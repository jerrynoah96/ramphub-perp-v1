import { expect, test, type Page } from "@playwright/test";

import { connect, noTour, price, ticketButton, withWallet } from "./helpers";

/**
 * Every validation error says what is wrong and how to fix it, and offers a
 * one-click fix where one exists; after the fix the trade can go ahead.
 */

const ticket = (page: Page) => page.getByRole("complementary", { name: "Order ticket" });

async function fixWith(page: Page, error: RegExp, fix: string | RegExp) {
  // The first copy is under the field (the button repeats it).
  const message = ticket(page).getByText(error).first();
  await expect(message).toBeVisible();
  await ticket(page).getByRole("button", { name: fix }).click();
  await expect(message).toHaveCount(0);
}

test.beforeEach(async ({ page }) => {
  await noTour(page);
  await withWallet(page, 1_000);
  await page.goto("/trade");
  await connect(page);
});

test("amount errors explain themselves and fix in one click", async ({ page }) => {
  const amount = ticket(page).getByRole("textbox", { name: "Amount" });
  await amount.fill("5");
  await fixWith(page, /Put in at least \$10\./, "Use $10");
  await expect(amount).toHaveValue("10");

  await amount.fill("5000");
  await fixWith(
    page,
    /More than your \$1,000\.00 balance\. Lower it, or use all of it\./,
    /^Use \$1,000/,
  );
  await expect(amount).toHaveValue("1000");
  await expect(ticketButton(page)).toBeEnabled();
});

test("a stop on the wrong side is explained and replaced in one click", async ({ page }) => {
  await ticket(page).getByRole("textbox", { name: "Amount" }).fill("100");
  const mark = await price("SOL");
  await ticket(page)
    .getByRole("textbox", { name: "Stop-loss" })
    .fill(String(Math.ceil(mark * 1.1)));
  await fixWith(page, /For a long, the stop goes below the current price\./, /^Use \$/);
  const stop = Number(await ticket(page).getByRole("textbox", { name: "Stop-loss" }).inputValue());
  expect(stop).toBeLessThan(mark);
  await expect(ticketButton(page)).toBeEnabled();
});

test("a take-profit on the wrong side or not a price is removed in one click", async ({ page }) => {
  await ticket(page).getByRole("textbox", { name: "Amount" }).fill("100");
  const tp = ticket(page).getByRole("textbox", { name: "Take-profit" });
  const mark = await price("SOL");
  await tp.fill(String(Math.floor(mark * 0.95)));
  await fixWith(page, /For a long, the take-profit goes above the current price\./, "Remove it");
  await expect(tp).toHaveValue("");

  await tp.fill("abc");
  await fixWith(page, /That isn't a price\./, "Remove it");
  await expect(tp).toHaveValue("");
  await expect(ticketButton(page)).toBeEnabled();
});

test("leverage too high for the stop suggests the highest safe leverage", async ({ page }) => {
  await ticket(page).getByRole("textbox", { name: "Amount" }).fill("100");
  const mark = await price("SOL");
  await ticket(page)
    .getByRole("textbox", { name: "Stop-loss" })
    .fill((mark * 0.93).toFixed(2));
  await ticket(page).getByRole("slider", { name: "Starting leverage" }).focus();
  await page.keyboard.press("End");
  const alert = ticket(page).getByRole("alert").filter({ hasText: "could be liquidated" });
  await expect(alert).toBeVisible();
  await alert.getByRole("button", { name: /^Use [\d.]+x$/ }).click();
  await expect(alert).toHaveCount(0);
  await expect(ticketButton(page)).toBeEnabled();
});
