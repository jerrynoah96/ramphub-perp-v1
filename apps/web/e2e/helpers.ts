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

/** Mark the first-run tours (trade page and curve editor) as seen. */
export async function noTour(page: Page) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem("bp-tour-done", "1");
      localStorage.setItem("bp-editor-tour-done", "1");
    } catch {
      // ignore
    }
  });
}

/** The order ticket's main button (Long SOL / Short SOL / Enter a size). */
export const ticketButton = (page: Page) =>
  page.getByRole("complementary", { name: "Order ticket" }).getByRole("button", {
    name: /^(Long|Short) [A-Z]+$/,
  });

export async function setPrice(symbol: string, usd: number) {
  return control("/price", { symbol, usd });
}

/** The wallet's USDC on the local cluster, in dollars. */
export async function usdcBalance(owner: string): Promise<number> {
  const deployment = (await (await fetch(`${CONTROL}/deployment`)).json()) as { usdcMint: string };
  const response = await fetch(process.env.LOCALNET_RPC_URL ?? "http://127.0.0.1:8899", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getTokenAccountsByOwner",
      params: [
        owner,
        { mint: deployment.usdcMint },
        { encoding: "jsonParsed", commitment: "confirmed" },
      ],
    }),
  });
  const body = (await response.json()) as {
    result: {
      value: { account: { data: { parsed: { info: { tokenAmount: { uiAmount: number } } } } } }[];
    };
  };
  return body.result.value.reduce(
    (sum, a) => sum + a.account.data.parsed.info.tokenAmount.uiAmount,
    0,
  );
}
