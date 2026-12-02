import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

import { connect, noTour, ticketButton, withWallet } from "./helpers";

/** WCAG 2 A/AA checks (contrast included) on every screen in both themes. */

async function audit(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    // The chart canvas draws its own axis text; its colours come from the same tokens.
    .exclude("canvas")
    .analyze();
  const summary = results.violations.map((v) => ({
    id: v.id,
    impact: v.impact,
    targets: v.nodes.slice(0, 5).map((n) => `${n.target.join(" ")} :: ${n.failureSummary}`),
  }));
  expect(summary).toEqual([]);
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await noTour(page);
      await page.addInitScript((t) => localStorage.setItem("bp-theme", t), theme);
    });

    test("landing", async ({ page }) => {
      await page.goto("/");
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await audit(page);
    });

    test("trade", async ({ page }) => {
      await page.goto("/trade");
      await page.getByRole("textbox", { name: "Amount" }).fill("100");
      await expect(page.getByTestId("worst-case")).toContainText("$");
      await audit(page);
    });

    test("curve editor", async ({ page }) => {
      await page.goto("/trade");
      await page.getByRole("textbox", { name: "Amount" }).fill("100");
      await page.getByRole("button", { name: "Customize" }).click();
      await expect(page.getByRole("dialog", { name: "Your leverage curve" })).toBeVisible();
      await audit(page);
    });

    test("open position", async ({ page }) => {
      await withWallet(page);
      await page.goto("/trade");
      await connect(page);
      await page.getByRole("textbox", { name: "Amount" }).fill("100");
      await ticketButton(page).click();
      await page.getByRole("button", { name: "Open protected trade" }).click();
      await expect(page.getByTestId("worst-case")).toContainText("$", { timeout: 60_000 });
      await expect(page.getByTestId("floor-order")).toContainText("Stop order");
      await audit(page);
    });

    test("replay", async ({ page }) => {
      await page.goto("/replay");
      await expect(page.getByText("Normal perp", { exact: true }).last()).toBeVisible({
        timeout: 20_000,
      });
      await audit(page);
    });

    test("positions", async ({ page }) => {
      await page.goto("/positions");
      await expect(page.getByRole("heading", { name: "Your positions" })).toBeVisible();
      await audit(page);
    });
  });
}
