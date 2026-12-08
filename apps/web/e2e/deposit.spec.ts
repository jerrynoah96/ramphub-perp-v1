import { expect, test, type Page } from "@playwright/test";

import { connect, noTour, usdcBalance, withWallet } from "./helpers";

/**
 * Deposits from other chains through Aurora Intents (D-057): an estimate while
 * typing, a deposit address on the source chain, and progress until USDC on
 * Solana arrives. Aurora is stood in for by default; AURORA_LIVE=1 calls it
 * for real (an estimate and a deposit address; nothing is sent).
 */

const LIVE = process.env.AURORA_LIVE === "1";
const REFUND = "0x1111111111111111111111111111111111111111";

async function openAddFunds(page: Page) {
  await noTour(page);
  await withWallet(page);
  await page.goto("/trade");
  await connect(page);
  await page
    .getByRole("button", { name: /^[1-9A-HJ-NP-Za-km-z]{4}\.\.\.[1-9A-HJ-NP-Za-km-z]{4}$/ })
    .first()
    .click();
  await page.getByRole("menuitem", { name: "Add funds" }).click();
  const fromOther = page.getByRole("radio", { name: "From another chain" });
  test.skip(
    !(await fromOther.isVisible({ timeout: 5_000 }).catch(() => false)),
    "NEXT_PUBLIC_AURORA_APP_KEY is not set for this build",
  );
  await fromOther.click();
}

test("Add funds gives test money on a test network, with no test panel on the page", async ({
  page,
}) => {
  await noTour(page);
  const wallet = await withWallet(page, 1);
  await page.goto("/trade");
  await connect(page);
  await expect(page.getByRole("button", { name: "Test controls" })).toHaveCount(0);
  await page
    .getByRole("button", { name: /^[1-9A-HJ-NP-Za-km-z]{4}\.\.\.[1-9A-HJ-NP-Za-km-z]{4}$/ })
    .first()
    .click();
  await page.getByRole("menuitem", { name: "Add funds" }).click();
  const funds = page.getByRole("region", { name: "Test funds" });
  await funds.getByRole("button", { name: /Get 1,000 test USDC/ }).click();
  await expect(page.getByText("Test funds sent")).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => usdcBalance(wallet.address), { timeout: 15_000 }).toBe(1_001);
});

async function standInForAurora(page: Page) {
  let polls = 0;
  await page.route("https://intents-api.aurora.dev/api/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/api/tokens/")) {
      return route.fulfill({
        json: {
          tokens: [
            { assetId: "nep141:base-usdc", decimals: 6, blockchain: "base", symbol: "USDC" },
            { assetId: "nep141:eth-usdc", decimals: 6, blockchain: "eth", symbol: "USDC" },
            { assetId: "nep141:eth", decimals: 18, blockchain: "eth", symbol: "ETH" },
            { assetId: "nep141:tron-usdt", decimals: 6, blockchain: "tron", symbol: "USDT" },
          ],
        },
      });
    }
    if (url.includes("/api/quote/")) {
      const body = route.request().postDataJSON() as {
        dry: boolean;
        amount: string;
        refundTo: string;
      };
      expect(body.amount).toBe("25000000");
      if (!body.dry) expect(body.refundTo).toBe(REFUND);
      return route.fulfill({
        json: {
          quote: {
            amountInFormatted: "25.0",
            amountOutFormatted: "24.97",
            minAmountOut: "24720000",
            timeEstimate: 32,
            ...(body.dry
              ? {}
              : {
                  depositAddress: "0xa2D2358a57F466B44783968f5680D91E132acDAE",
                  deadline: "2026-11-12T13:24:25.000Z",
                }),
          },
        },
      });
    }
    if (url.includes("/api/transactions/")) {
      polls++;
      const status = polls < 2 ? "PENDING_DEPOSIT" : polls < 3 ? "PROCESSING" : "SUCCESS";
      return route.fulfill({
        json: [
          {
            depositAddress: "0xa2D2358a57F466B44783968f5680D91E132acDAE",
            status,
            amountOutFormatted: "24.97",
          },
        ],
      });
    }
    return route.continue();
  });
}

test("a deposit from another chain arrives as USDC on Solana", async ({ page }) => {
  test.skip(LIVE, "stand-in run");
  test.setTimeout(90_000);
  await standInForAurora(page);
  await openAddFunds(page);
  const box = page.getByTestId("cross-chain-deposit");

  await box.getByLabel("From").selectOption("base");
  await box.getByLabel("Amount to send").fill("25");
  await expect(box).toContainText("You'll receive about 24.97 USDC on Solana");
  const get = box.getByRole("button", { name: "Get deposit address" });
  await expect(get).toBeDisabled();
  await box.getByLabel(/Your Base address/).fill("0x123");
  await expect(box).toContainText("That isn't a Base address.");
  await box.getByLabel(/Your Base address/).fill(REFUND);
  await get.click();

  await expect(box).toContainText("Send exactly 25.0 USDC on Base to this address:");
  await expect(box).toContainText("0xa2D2358a57F466B44783968f5680D91E132acDAE");
  await expect(box).toContainText("Only USDC on Base.");
  const status = box.getByRole("status");
  await expect(status).toContainText("Waiting for your deposit.");
  await expect(status).toContainText("Converting to USDC on Solana.", { timeout: 20_000 });
  await expect(status).toContainText("Done: 24.97 USDC arrived in your Solana wallet.", {
    timeout: 20_000,
  });
});

test("live: Aurora quotes and returns a real deposit address", async ({ page }) => {
  test.skip(!LIVE, "set AURORA_LIVE=1 to call Aurora");
  await openAddFunds(page);
  const box = page.getByTestId("cross-chain-deposit");
  await box.getByLabel("From").selectOption("base");
  await box.getByLabel("Amount to send").fill("25");
  await expect(box).toContainText(/You'll receive about \d+\.\d+ USDC on Solana/, {
    timeout: 20_000,
  });
  await box.getByLabel(/Your Base address/).fill(REFUND);
  await box.getByRole("button", { name: "Get deposit address" }).click();
  await expect(box).toContainText(/0x[0-9a-fA-F]{40}/, { timeout: 20_000 });
  await expect(box.getByRole("status")).toContainText("Waiting for your deposit.");
});
