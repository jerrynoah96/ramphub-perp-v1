import { expect, test, type Page } from "@playwright/test";

import { connect, noTour, withWallet } from "./helpers";

/**
 * The security headers are sent, and no page breaks them: every request the
 * app makes (RPC, indexer, Phoenix, control API) is inside the policy.
 */

function cspViolations(page: Page): string[] {
  const seen: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy|Refused to (connect|load|execute|frame)/i.test(message.text())) {
      seen.push(message.text());
    }
  });
  return seen;
}

test("every page sends the security headers", async ({ request }) => {
  for (const path of ["/", "/trade", "/replay", "/positions"]) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(200);
    const headers = response.headers();
    expect(headers["content-security-policy"], path).toContain("frame-ancestors 'none'");
    expect(headers["content-security-policy"], path).toContain("object-src 'none'");
    expect(headers["x-frame-options"], path).toBe("DENY");
    expect(headers["x-content-type-options"], path).toBe("nosniff");
    expect(headers["x-powered-by"], path).toBeUndefined();
  }
});

test("no page trips the content security policy", async ({ page }) => {
  const violations = cspViolations(page);
  await noTour(page);
  await withWallet(page);
  for (const path of ["/", "/replay", "/positions"]) {
    await page.goto(path);
    await page.waitForLoadState("networkidle");
  }
  await page.goto("/trade");
  await connect(page);
  await page.getByRole("textbox", { name: "Amount" }).fill("100");
  await expect(page.getByTestId("worst-case")).toContainText("$");
  await page.waitForLoadState("networkidle");
  expect(violations).toEqual([]);
});
