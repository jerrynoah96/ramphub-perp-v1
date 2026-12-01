import { describe, expect, it } from "vitest";

import {
  formatAssetAmount,
  formatLeverage,
  formatPercent,
  formatPrice,
  formatUsd,
  truncateAddress,
} from "@/lib/format";

describe("formatUsd", () => {
  it("follows the money rules", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.004)).toBe("<$0.01");
    expect(formatUsd(-0.004, { sign: "always" })).toBe("-<$0.01");
    expect(formatUsd(-0.001)).toBe("-<$0.01");
    expect(formatUsd(1234.5)).toBe("$1,234.50");
    expect(formatUsd(1234.5, { context: "compact" })).toBe("$1.2K");
    expect(formatUsd(1.52e12, { context: "compact" })).toBe("$1.5T");
    expect(formatUsd(49.62)).toBe("$49.62");
    expect(formatUsd(12.5, { sign: "always" })).toBe("+$12.50");
    expect(formatUsd(-12.5, { sign: "always" })).toBe("-$12.50");
    expect(formatUsd(-0)).toBe("$0.00");
    expect(formatUsd(Number.NaN)).toBe("--");
    expect(formatUsd(null)).toBe("--");
    expect(formatUsd(Number.POSITIVE_INFINITY)).toBe("--");
  });
});

describe("formatPrice", () => {
  it("sizes precision by magnitude and never abbreviates", () => {
    expect(formatPrice(84_000)).toBe("$84,000.00");
    expect(formatPrice(142.1234, "compact")).toBe("$142");
    expect(formatPrice(142.1234)).toBe("$142.12");
    expect(formatPrice(12.3456, "compact")).toBe("$12.3");
    expect(formatPrice(12.3456)).toBe("$12.346");
    expect(formatPrice(0.1235, "compact")).toBe("$0.124");
    expect(formatPrice(0.00005835, "compact")).toBe("$0.0₄58");
    expect(formatPrice(0.00005835)).toBe("$0.0₄5835");
    expect(formatPrice(undefined)).toBe("--");
  });
});

describe("formatPercent", () => {
  it("keeps two decimals and marks tiny values", () => {
    expect(formatPercent(0)).toBe("0.00%");
    expect(formatPercent(0.004)).toBe("<0.01%");
    expect(formatPercent(-0.004, { sign: "always" })).toBe("-<0.01%");
    expect(formatPercent(12.345)).toBe("12.35%");
    expect(formatPercent(123.456)).toBe("123.5%");
    expect(formatPercent(10250.4)).toBe("10,250%");
    expect(formatPercent(-49.6, { sign: "always" })).toBe("-49.60%");
  });
});

describe("formatLeverage", () => {
  it("shows hundredths as a short multiplier", () => {
    expect(formatLeverage(1000)).toBe("10x");
    expect(formatLeverage(750)).toBe("7.5x");
    expect(formatLeverage(1234)).toBe("12.34x");
    expect(formatLeverage(0)).toBe("0x");
    expect(formatLeverage(null)).toBe("--");
  });
});

describe("formatAssetAmount", () => {
  it("sizes decimals by the asset's price", () => {
    expect(formatAssetAmount(1.23456789, "BTC", 84_000, "compact")).toBe("1.234568 BTC");
    expect(formatAssetAmount(12.5, "SOL", 118, "compact")).toBe("12.5 SOL");
    expect(formatAssetAmount(0, "SOL", 118)).toBe("0 SOL");
    expect(formatAssetAmount(0.0000001, "SOL", 118, "compact")).toBe("<0.00001 SOL");
  });
});

it("truncates addresses", () => {
  expect(truncateAddress("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU")).toBe("7xKX...gAsU");
  expect(truncateAddress("short")).toBe("short");
});
