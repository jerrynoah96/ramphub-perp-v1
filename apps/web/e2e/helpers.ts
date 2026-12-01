import { expect, type Page } from "@playwright/test";

import { testWallet, type TestWallet } from "./test-wallet";

export const CONTROL = process.env.LOCALNET_CONTROL_URL ?? "http://127.0.0.1:8788";

export async function control(path: string, body: unknown) {
  const response = await fetch(`${CONTROL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path}: ${await response.text()}`);
  return response.json();
}

export async function price(symbol: string): Promise<number> {
  const response = await fetch(`${CONTROL}/prices`);
  return ((await response.json()) as Record<string, number>)[symbol]!;
}

/** A funded test wallet injected into the page (not connected yet). */
export async function withWallet(page: Page, usdc = 1_000): Promise<TestWallet> {
  const wallet = testWallet();
  await control("/fund", { wallet: wallet.address, sol: 10, usdc });
  await page.addInitScript(wallet.initScript);
  return wallet;
}

export async function connect(page: Page) {
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await page.getByRole("menuitem", { name: "Test Wallet" }).click();
  await expect(
    page.getByRole("button", { name: /^[1-9A-HJ-NP-Za-km-z]{4}\.\.\.[1-9A-HJ-NP-Za-km-z]{4}$/ }),
  ).toBeVisible();
}
