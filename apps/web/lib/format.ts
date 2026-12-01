/**
 * Number display (display only; all math stays in bigint units). Follows the
 * project's formatting rules: `--` for missing values, no signed zero, no
 * scientific notation, `<$0.01` for tiny non-zero amounts, K/M/B/T only in
 * compact money, prices never abbreviated.
 */

export type Context = "compact" | "detailed";
export type Sign = "auto" | "always";

const PLACEHOLDER = "--";
const SUBSCRIPT = "₀₁₂₃₄₅₆₇₈₉";

function valid(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

/**
 * Round half away from zero to `decimals`. The scaled value is cleaned to 12
 * significant digits first so binary noise (0.1235 stored as 0.12349...)
 * does not round the wrong way.
 */
function roundAway(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const scaled = Number((Math.abs(value) * factor).toPrecision(12));
  return (Math.sign(value) * Math.round(scaled)) / factor;
}

function grouped(abs: number, decimals: number): string {
  return abs.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
    useGrouping: true,
  });
}

function signPrefix(negative: boolean, sign: Sign): string {
  if (negative) return "-";
  return sign === "always" ? "+" : "";
}

function leadingZeros(abs: number): number {
  if (abs >= 1 || abs === 0) return 0;
  const digits = abs.toFixed(20).split(".")[1] ?? "";
  let count = 0;
  for (const ch of digits) {
    if (ch !== "0") break;
    count++;
  }
  return count;
}

function subscript(abs: number, significant: number): string {
  const zeros = leadingZeros(abs);
  const fixed = abs.toFixed(zeros + significant);
  const digits = (fixed.split(".")[1] ?? "").slice(zeros, zeros + significant);
  const n = String(zeros)
    .split("")
    .map((d) => SUBSCRIPT[Number(d)])
    .join("");
  return `0.0${n}${digits}`;
}

const ABBREVIATIONS: [number, string][] = [
  [1e12, "T"],
  [1e9, "B"],
  [1e6, "M"],
  [1e3, "K"],
];

/** US dollars: `$1,234.50`, compact `$1.2K`, tiny `<$0.01`. */
export function formatUsd(
  value: number | null | undefined,
  options: { context?: Context; sign?: Sign } = {},
): string {
  if (!valid(value)) return PLACEHOLDER;
  const context = options.context ?? "detailed";
  const sign = options.sign ?? "auto";
  const rounded = roundAway(value, 2);
  if (rounded === 0) {
    if (value === 0) return "$0.00";
    return `${signPrefix(value < 0, sign)}<$0.01`;
  }
  const negative = rounded < 0;
  const abs = Math.abs(rounded);
  if (context === "compact") {
    for (const [threshold, suffix] of ABBREVIATIONS) {
      if (abs >= threshold) {
        const short = roundAway(abs / threshold, 1)
          .toFixed(1)
          .replace(/\.0$/, "");
        return `${signPrefix(negative, sign)}$${short}${suffix}`;
      }
    }
  }
  return `${signPrefix(negative, sign)}$${grouped(abs, 2)}`;
}

/** A market price: never abbreviated, precision by magnitude. */
export function formatPrice(
  value: number | null | undefined,
  context: Context = "detailed",
): string {
  if (!valid(value)) return PLACEHOLDER;
  if (value === 0) return "$0.00";
  const negative = value < 0;
  const abs = Math.abs(value);
  let body: string;
  if (abs >= 1000) body = grouped(roundAway(abs, 2), 2);
  else if (abs >= 100)
    body = grouped(roundAway(abs, context === "compact" ? 0 : 2), context === "compact" ? 0 : 2);
  else if (abs >= 1)
    body = grouped(roundAway(abs, context === "compact" ? 1 : 3), context === "compact" ? 1 : 3);
  else if (leadingZeros(abs) >= 3) body = subscript(abs, context === "compact" ? 2 : 4);
  else {
    const significant = context === "compact" ? 3 : 5;
    const decimals = Math.min(8, leadingZeros(abs) + significant);
    body = roundAway(abs, decimals).toFixed(decimals);
  }
  return `${negative ? "-" : ""}$${body}`;
}

/** A price as the trader types it: exact to `decimals`, no symbol, no grouping. */
export function priceInputValue(value: number, decimals: number): string {
  if (!valid(value)) return "";
  return roundAway(value, decimals).toFixed(decimals);
}

/** Percent of a whole (`12.35%`); `value` is already in percent. */
export function formatPercent(
  value: number | null | undefined,
  options: { sign?: Sign; decimals?: number } = {},
): string {
  if (!valid(value)) return PLACEHOLDER;
  const sign = options.sign ?? "auto";
  const abs = Math.abs(value);
  const decimals = options.decimals ?? (abs >= 1000 ? 0 : abs >= 100 ? 1 : 2);
  const rounded = roundAway(value, decimals);
  if (rounded === 0) {
    if (value === 0) return `${(0).toFixed(decimals)}%`;
    return `${signPrefix(value < 0, sign)}<${(10 ** -decimals).toFixed(decimals)}%`;
  }
  return `${signPrefix(rounded < 0, sign)}${grouped(Math.abs(rounded), decimals)}%`;
}

/** Leverage from hundredths (`750` -> `7.5x`): up to 2 decimals, zeros trimmed. */
export function formatLeverage(hundredths: number | null | undefined): string {
  if (!valid(hundredths)) return PLACEHOLDER;
  const x = hundredths / 100;
  if (x === 0) return "0x";
  const text = roundAway(x, 2)
    .toFixed(2)
    .replace(/\.?0+$/, "");
  return `${text}x`;
}

/** An amount of the market's asset (`1.25 SOL`), decimals sized by its price. */
export function formatAssetAmount(
  amount: number | null | undefined,
  symbol: string,
  priceUsd: number,
  context: Context = "detailed",
): string {
  if (!valid(amount)) return PLACEHOLDER;
  if (amount === 0) return `0 ${symbol}`;
  const threshold = context === "compact" ? 0.01 : 0.0001;
  const max = context === "compact" ? 6 : 12;
  const decimals =
    priceUsd > 0 ? Math.min(max, Math.max(0, Math.ceil(-Math.log10(threshold / priceUsd)))) : 4;
  const rounded = roundAway(amount, decimals);
  if (rounded === 0) return `<${(10 ** -decimals).toFixed(decimals)} ${symbol}`;
  const text = grouped(Math.abs(rounded), decimals).replace(/\.?0+$/, "");
  return `${rounded < 0 ? "-" : ""}${text} ${symbol}`;
}

/** `7xKX...p2aB`. */
export function truncateAddress(address: string, chars = 4): string {
  if (address.length <= chars * 2 + 3) return address;
  return `${address.slice(0, chars)}...${address.slice(-chars)}`;
}

/** "3 min ago", "2 h ago", or a date for older times. */
export function formatRelativeTime(unixSeconds: number | null, now = Date.now()): string {
  if (unixSeconds === null) return PLACEHOLDER;
  const seconds = Math.max(0, Math.round(now / 1000 - unixSeconds));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  return new Date(unixSeconds * 1000).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
}
