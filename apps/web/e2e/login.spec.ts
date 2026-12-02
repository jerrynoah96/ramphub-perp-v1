import { expect, test } from "@playwright/test";

import { noTour, withWallet } from "./helpers";

/**
 * With a Privy app configured (NEXT_PUBLIC_PRIVY_APP_ID, D-055) the header
 * offers "Continue with Google" first and browser wallets below it.
 */

test.beforeEach(async ({ page }) => {
  await noTour(page);
  await page.goto("/trade");
  const login = page.getByRole("button", { name: "Log in or connect wallet" }).first();
  test.skip(
    !(await login.isVisible({ timeout: 10_000 }).catch(() => false)),
    "Privy is not configured for this build",
  );
});

test("the login menu offers Google and still connects a browser wallet", async ({ page }) => {
  const wallet = await withWallet(page);
  await page.reload();
  const login = page.getByRole("button", { name: "Log in or connect wallet" }).first();
  await expect(login).toBeEnabled();
  await login.click();
  await expect(page.getByRole("menuitem", { name: "Continue with Google" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Test Wallet" }).click();

  const short = `${wallet.address.slice(0, 4)}...${wallet.address.slice(-4)}`;
  await page.getByRole("button", { name: short }).click();
  await page.getByRole("menuitem", { name: "Add funds" }).click();
  const dialog = page.getByRole("dialog", { name: "Add funds" });
  await expect(dialog).toContainText(wallet.address);
  await expect(dialog).toContainText("USDC");
});

test("Continue with Google goes to Google's sign-in", async ({ page }) => {
  await page.getByRole("button", { name: "Log in or connect wallet" }).first().click();
  await page.getByRole("menuitem", { name: "Continue with Google" }).click();
  const notOn = page.getByText("Google sign-in isn't turned on for this app yet");
  const outcome = await Promise.race([
    page.waitForURL(/accounts\.google\.com/, { timeout: 30_000 }).then(() => "google"),
    notOn.waitFor({ timeout: 30_000 }).then(() => "off"),
  ]);
  // Google is enabled in Privy's dashboard, not in code (BLOCKERS.md B-009).
  test.skip(outcome === "off", "Google login is not enabled for this Privy app");
  expect(outcome).toBe("google");
});

test("a Google sign-in that can't finish says so", async ({ page }) => {
  // Start a real sign-in, stop at Google, then come back with a code Privy
  // will refuse: the app must explain it rather than look signed out.
  await page.route("https://accounts.google.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<p>Google stand-in</p>" }),
  );
  await page.getByRole("button", { name: "Log in or connect wallet" }).first().click();
  await page.getByRole("menuitem", { name: "Continue with Google" }).click();
  await page.waitForURL(/accounts\.google\.com/, { timeout: 30_000 });
  await page.goto("/trade");
  const state = await page.evaluate(() => JSON.parse(localStorage.getItem("privy:state_code")!));
  await page.goto(
    `/trade?privy_oauth_state=${encodeURIComponent(state)}&privy_oauth_provider=google&privy_oauth_code=expired`,
  );
  await expect(page.getByText("The sign-in didn't finish")).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL(/\/trade$/);
});
