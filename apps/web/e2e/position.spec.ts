import { expect, test, type Page } from "@playwright/test";

import { connect, noTour, price, setPrice, ticketButton, usdcBalance, withWallet } from "./helpers";

/**
 * A protected trade's whole life on the local cluster: the permissionless
 * crank steps it down, back up, into a boost and under the pullback cap,
 * the floor order is resized at every step, the key numbers stay above the
 * fold, and closing takes two clicks and returns the money to the wallet.
 */

const STEP_TIMEOUT = 45_000;

async function openTrade(page: Page) {
  await page.goto("/trade");
  await connect(page);
  await page.getByRole("textbox", { name: "Amount" }).fill("100");
  await expect(page.getByRole("radio", { name: /Balanced/ })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await ticketButton(page).click();
  await page.getByRole("button", { name: "Open protected trade" }).click();
  await expect(page).toHaveURL(/\/positions\/[1-9A-HJ-NP-Za-km-z]{32,44}$/, { timeout: 60_000 });
}

const floorText = (page: Page) => page.getByTestId("floor-order").innerText();
const steps = (page: Page) => page.getByRole("tabpanel");

async function expectStep(page: Page, title: RegExp, floorBefore: string) {
  await expect(steps(page).getByText(title).first()).toBeVisible({ timeout: STEP_TIMEOUT });
  // The floor is resized to the new position in the same transaction.
  await expect(page.getByTestId("floor-order")).not.toHaveText(floorBefore, {
    timeout: STEP_TIMEOUT,
  });
  return floorText(page);
}

test("the crank steps the trade down, up and under the pullback cap; closing returns the money", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await noTour(page);
  const wallet = await withWallet(page, 1_000);
  const start = await price("SOL");
  try {
    await openTrade(page);
    await expect(page.getByRole("heading", { name: "Long SOL" })).toBeVisible();

    // Worst case, leverage and zone are visible without scrolling.
    for (const id of ["worst-case", "leverage-now", "current-zone"]) {
      await expect(page.getByTestId(id)).toBeInViewport();
    }
    await expect(page.getByTestId("worst-case")).toContainText("$");
    await expect(page.getByTestId("leverage-now")).toContainText("5x");
    await expect(page.getByTestId("current-zone")).toContainText("Starting zone, 5x");
    let floor = await floorText(page);
    // Simulated venue: an order sized in SOL; Phoenix: one order on 100% of
    // the position, shown with the size it covers now.
    expect(floor).toMatch(/^Stop order (for [\d.]+ SOL at |at \$[\d,.]+ for all [\d.]+ SOL)/);
    // What happens next, the liquidation price and the normal-perp comparison.
    await expect(page.getByTestId("next-steps")).toContainText(/falls to \$[\d,.]+: 3\.5x/);
    await expect(page.getByTestId("next-steps")).toContainText(/rises to \$[\d,.]+: 6x/);
    await expect(page.getByTestId("liquidation")).toContainText("$");
    await expect(page.getByTestId("vs-normal")).toContainText("normal:");

    // Down through the first protection level (Balanced: 3.5x at -2.4%).
    await setPrice("SOL", start * 0.975);
    floor = await expectStep(page, /^Stepped down to 3\.5x$/, floor);
    await expect(page.getByTestId("current-zone")).toContainText("Protection zone, 3.5x");
    // Right at the step it trails a normal perp by the resize's fee and
    // spread; as price keeps falling (no mark until -4.8%) it pulls ahead.
    await setPrice("SOL", start * 0.96);
    await expect(page.getByTestId("vs-normal").locator("dd").first()).toContainText("+$", {
      timeout: STEP_TIMEOUT,
    });

    // Back past the recovery buffer: leverage returns to 5x.
    await setPrice("SOL", start * 1.005);
    floor = await expectStep(page, /^Stepped up to 5x$/, floor);

    // Into the first boost level (6x at +4%), which arms pullback protection.
    await setPrice("SOL", start * 1.045);
    floor = await expectStep(page, /^Stepped up to 6x$/, floor);
    await expect(page.getByTestId("current-zone")).toContainText("Boost zone, 6x");

    // A 1.5% pullback from the best price caps leverage at 4x.
    await setPrice("SOL", start * 1.045 * 0.98);
    floor = await expectStep(page, /^Pullback cap: 4x$/, floor);
    await expect(page.getByTestId("pullback-status")).toContainText("capped at 4x");

    // Close: two clicks plus the wallet's approval (automatic in the test wallet).
    const before = await usdcBalance(wallet.address);
    let clicks = 0;
    clicks++;
    await page.getByRole("button", { name: "Close", exact: true }).click();
    clicks++;
    await page.getByRole("button", { name: "Close and withdraw" }).click();
    expect(clicks).toBeLessThanOrEqual(2);
    await expect(page.getByText("Closed", { exact: true }).first()).toBeVisible({
      timeout: STEP_TIMEOUT,
    });
    // A closed trade opens on its savings report, compared with a normal perp.
    await expect(page.getByRole("tab", { name: "Savings report" })).toHaveAttribute(
      "aria-selected",
      "true",
      { timeout: STEP_TIMEOUT },
    );
    await expect(steps(page).getByText("A normal perp", { exact: true })).toBeVisible();
    await page.getByRole("tab", { name: /^Steps/ }).click();
    await expect(
      steps(page)
        .getByText(/returned to your wallet/)
        .first(),
    ).toBeVisible();
    const returned = Number(
      (await page.getByTestId("your-money").locator("dd").first().innerText()).replace(
        /[^\d.]/g,
        "",
      ),
    );
    expect(returned).toBeGreaterThan(80);
    await expect
      .poll(async () => (await usdcBalance(wallet.address)) - before, { timeout: STEP_TIMEOUT })
      .toBeCloseTo(returned, 1);
  } finally {
    await setPrice("SOL", start);
  }
});
