import { expect, test } from "@playwright/test";

import { connect, noTour, price, setPrice, usdcBalance, withWallet } from "./helpers";

const STEP_TIMEOUT = 45_000;

/**
 * A limit entry placed from the ticket waits with the money in and is opened
 * by the permissionless crank once the price reaches it (D-052); then part of
 * it is taken out from the close dialog (D-053).
 */
test("a limit waits, opens at its price, and part of it can be taken out", async ({ page }) => {
  test.setTimeout(240_000);
  await noTour(page);
  const wallet = await withWallet(page, 1_000);
  const start = await price("SOL");
  try {
    await setPrice("SOL", start);
    await page.goto("/trade");
    await connect(page);
    await page
      .getByRole("radiogroup", { name: "Order type" })
      .getByRole("radio", { name: "Limit" })
      .click();
    // Prefilled 1% below the price for a long.
    await expect(page.getByRole("textbox", { name: "Limit price" })).not.toHaveValue("");
    await page.getByRole("textbox", { name: "Amount" }).fill("100");
    await page
      .getByRole("complementary", { name: "Order ticket" })
      .getByRole("button", { name: "Place limit long" })
      .click();
    await expect(page.getByText(/It waits until SOL falls to/)).toBeVisible();
    await page.getByRole("button", { name: "Place limit order" }).click();
    await expect(page).toHaveURL(/\/positions\/[1-9A-HJ-NP-Za-km-z]{32,44}$/, { timeout: 60_000 });
    await expect(page.getByTestId("limit-waiting")).toContainText("Waiting to open at");
    await expect(page.getByText("Limit placed").first()).toBeVisible({ timeout: STEP_TIMEOUT });

    // The price comes down through the limit: the crank opens it.
    await setPrice("SOL", start * 0.985);
    await expect(page.getByText(/^Opened at /).first()).toBeVisible({ timeout: STEP_TIMEOUT });
    await expect(page.getByTestId("limit-waiting")).toHaveCount(0, { timeout: STEP_TIMEOUT });
    await expect(page.getByTestId("floor-order")).toContainText("Stop order");

    // Take half of it out.
    const before = await usdcBalance(wallet.address);
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page
      .getByRole("radiogroup", { name: "How much to close" })
      .getByRole("radio", { name: "50%" })
      .click();
    await page.getByRole("button", { name: "Take out 50%" }).click();
    await expect(page.getByText("Took out 50%").first()).toBeVisible({ timeout: STEP_TIMEOUT });
    await expect
      .poll(() => usdcBalance(wallet.address), { timeout: STEP_TIMEOUT })
      .toBeGreaterThan(before + 40);
    // Still open, the rest at the same leverage with its stop.
    await expect(page.getByTestId("floor-order")).toContainText("Stop order");
  } finally {
    await fetch("http://127.0.0.1:8788/live", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ symbol: "SOL" }),
    });
  }
});
