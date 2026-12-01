import { expect, test } from "@playwright/test";

import { connect, withWallet } from "./helpers";

test("open a protected trade with a preset in a few clicks", async ({ page }) => {
  await withWallet(page);
  await page.goto("/trade");
  await connect(page);
  const started = Date.now();
  let clicks = 0;
  const click = async (locator: ReturnType<typeof page.getByRole>) => {
    clicks++;
    await locator.click();
  };

  await click(page.getByRole("textbox", { name: "Amount" }));
  await page.keyboard.type("100");
  await click(page.getByRole("button", { name: "Continue" }));
  await expect(page.getByRole("textbox", { name: "Stop-loss" })).not.toHaveValue("");
  await click(page.getByRole("button", { name: "Continue" }));
  await expect(page.getByRole("radio", { name: /Balanced/ })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(page.getByTestId("worst-case")).toContainText("$");
  await click(page.getByRole("button", { name: /^Review/ }));
  await expect(page.getByText(/You're going long SOL with \$100\.00 at 5x\./)).toBeVisible();
  await click(page.getByRole("button", { name: "Open protected trade" }));

  await expect(page).toHaveURL(/\/positions\/[1-9A-HJ-NP-Za-km-z]{32,44}$/, { timeout: 60_000 });
  await expect(page.getByRole("heading", { name: "Long SOL" })).toBeVisible();
  expect(clicks).toBeLessThanOrEqual(6);
  expect(Date.now() - started).toBeLessThan(120_000);
});
