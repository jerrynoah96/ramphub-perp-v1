import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import { connect, noTour, ticketButton, withWallet } from "./helpers";

/**
 * "Describe it" (D-056): the trader types how leverage should move, sees it
 * read back in plain words, and opens the trade with that curve.
 */
test("a curve described in plain words opens as the trade's curve", async ({ page }) => {
  await noTour(page);
  await withWallet(page);
  await page.goto("/trade");
  await connect(page);
  await page.getByRole("textbox", { name: "Amount" }).fill("100");
  await expect(page.getByRole("textbox", { name: "Stop-loss" })).not.toHaveValue("");

  await page.getByRole("button", { name: "Describe it" }).click();
  const box = page.getByRole("textbox", { name: "Describe how your leverage should move" });
  await box.fill("Drop to 2x if it falls 3%. Add 1x every 4% up, max 7x");
  await box.press("Enter");

  const readBack = page.getByRole("list", { name: "Your curve in words" });
  await expect(readBack).toContainText("your leverage drops to 2x");
  await expect(readBack).toContainText("your leverage grows to 7x");
  // The ticket's plan, in words: each level with its move from entry.
  const plan = page.getByRole("list", { name: "Your plan" });
  await expect(plan.getByRole("listitem").filter({ hasText: "(-3.0%)" })).toContainText("2x");
  await expect(plan.getByRole("listitem").filter({ hasText: "(+4.0%)" })).toContainText("6x");
  await expect(plan.getByRole("listitem").filter({ hasText: "(+8.0%)" })).toContainText("7x");
  await expect(plan).toContainText("your stop-loss closes everything");
  // It is now the trader's own curve, editable by hand.
  await expect(page.getByRole("button", { name: "Edit curve" })).toBeVisible();

  await ticketButton(page).click();
  await expect(page.getByText(/your leverage drops to 2x/).first()).toBeVisible();
  await page.getByRole("button", { name: "Open protected trade" }).click();
  await expect(page).toHaveURL(/\/positions\/[1-9A-HJ-NP-Za-km-z]{32,44}$/, { timeout: 60_000 });
});

test("text it can't read is explained, with examples to start from", async ({ page }) => {
  await noTour(page);
  await page.goto("/trade");
  await page.getByRole("textbox", { name: "Amount" }).fill("100");
  await page.getByRole("button", { name: "Describe it" }).click();
  const box = page.getByRole("textbox", { name: "Describe how your leverage should move" });
  await box.fill("make me rich");
  await page.getByRole("button", { name: "Build my curve" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "couldn't turn that" })).toBeVisible();

  // An example builds straight away.
  await page.getByRole("button", { name: "Drop to 2x if it falls 5%" }).click();
  await expect(page.getByRole("list", { name: "Your curve in words" })).toContainText(
    "drops to 2x",
  );

  // The open box passes the same WCAG 2.1 AA audit as every screen.
  const results = await new AxeBuilder({ page })
    .include('[data-testid="intent-box"]')
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
});
