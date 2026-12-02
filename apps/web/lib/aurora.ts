/**
 * Deposits from other chains through Aurora Intents (built on NEAR Intents,
 * D-057). The user sends a token on its own chain to a deposit address Aurora
 * gives; Aurora delivers USDC on Solana to the user's own Solana wallet. The
 * program never sees any of it: the trade then opens from that wallet as usual.
 *
 * API (https://docs.intents.aurora.dev): `GET /api/tokens/{key}`,
 * `POST /api/quote/{key}` (a deposit address when not `dry`),
 * `GET /api/transactions/{key}?walletAddress=` for status. The key is public
 * by design (Aurora: "can be used in public-facing services").
 */

export const AURORA_API = "https://intents-api.aurora.dev";

/** USDC on Solana (mint EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v), Aurora's asset id. */
export const SOLANA_USDC_ASSET = "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near";
export const SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export interface AuroraToken {
  assetId: string;
  decimals: number;
  blockchain: string;
  symbol: string;
  price?: number;
  contractAddress?: string | null;
}

/** The chains offered as sources, in the order shown, with how their addresses look. */
export const SOURCE_CHAINS: { id: string; name: string; address: "evm" | "tron" | "btc" }[] = [
  { id: "eth", name: "Ethereum", address: "evm" },
  { id: "base", name: "Base", address: "evm" },
  { id: "arb", name: "Arbitrum", address: "evm" },
  { id: "op", name: "Optimism", address: "evm" },
  { id: "pol", name: "Polygon", address: "evm" },
  { id: "bsc", name: "BNB Chain", address: "evm" },
  { id: "avax", name: "Avalanche", address: "evm" },
  { id: "tron", name: "Tron", address: "tron" },
  { id: "btc", name: "Bitcoin", address: "btc" },
];

/** Tokens offered on a source chain: stablecoins first, then the chain's main coins. */
const OFFERED = ["USDC", "USDT", "ETH", "BTC", "BNB", "POL", "AVAX", "TRX"];

export function sourceTokens(tokens: AuroraToken[], chain: string): AuroraToken[] {
  const seen = new Set<string>();
  return tokens
    .filter((t) => t.blockchain === chain && OFFERED.includes(t.symbol))
    .sort((a, b) => OFFERED.indexOf(a.symbol) - OFFERED.indexOf(b.symbol))
    .filter((t) => (seen.has(t.symbol) ? false : (seen.add(t.symbol), true)));
}

/** A typed decimal amount in the token's smallest unit; null when it isn't one. */
export function toUnits(text: string, decimals: number): bigint | null {
  const cleaned = text.replace(/[,\s]/g, "");
  const match = /^(\d+)(?:\.(\d*))?$/.exec(cleaned);
  if (!match) return null;
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) return null;
  const units = BigInt(match[1]! + fraction.padEnd(decimals, "0"));
  return units > 0n ? units : null;
}

/** Whether `address` can receive a refund on `chain`. */
export function validRefundAddress(chain: string, address: string): boolean {
  const kind = SOURCE_CHAINS.find((c) => c.id === chain)?.address;
  const a = address.trim();
  if (kind === "evm") return /^0x[0-9a-fA-F]{40}$/.test(a);
  if (kind === "tron") return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a);
  if (kind === "btc")
    return /^(bc1[02-9ac-hj-np-z]{11,71}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a);
  return false;
}

export interface QuoteInput {
  origin: AuroraToken;
  amount: bigint;
  /** The user's Solana wallet. */
  recipient: string;
  refundTo: string;
  /** false: a real deposit address. */
  dry: boolean;
  /** Slippage on the conversion, bps. */
  slippageBps?: number;
  now?: Date;
}

/** The quote request Aurora takes, to USDC on Solana. */
export function quoteRequest(input: QuoteInput) {
  const deadline = new Date((input.now ?? new Date()).getTime() + 60 * 60 * 1000);
  return {
    dry: input.dry,
    swapType: "EXACT_INPUT",
    slippageTolerance: input.slippageBps ?? 100,
    originAsset: input.origin.assetId,
    depositType: "ORIGIN_CHAIN",
    destinationAsset: SOLANA_USDC_ASSET,
    amount: input.amount.toString(),
    recipient: input.recipient,
    recipientType: "DESTINATION_CHAIN",
    refundTo: input.refundTo.trim(),
    refundType: "ORIGIN_CHAIN",
    deadline: deadline.toISOString(),
  };
}

export interface Quote {
  depositAddress?: string;
  depositMemo?: string;
  amountInFormatted: string;
  amountOutFormatted: string;
  minAmountOut: string;
  /** Seconds. */
  timeEstimate: number;
  deadline?: string;
}

export type DepositStatus =
  | "PENDING_DEPOSIT"
  | "KNOWN_DEPOSIT_TX"
  | "PROCESSING"
  | "SUCCESS"
  | "INCOMPLETE_DEPOSIT"
  | "REFUNDED"
  | "FAILED";

export interface DepositRecord {
  depositAddress: string;
  status: DepositStatus;
  amountOutFormatted?: string;
  destinationChainTxHashes?: { hash: string }[] | string[];
}

/** What a status means to the person waiting, and whether it is the end. */
export function statusText(
  status: DepositStatus | null,
  amountOut?: string,
): { text: string; done: boolean; ok: boolean } {
  switch (status) {
    case "KNOWN_DEPOSIT_TX":
      return {
        text: "Deposit seen on its chain. Waiting for confirmations.",
        done: false,
        ok: true,
      };
    case "PROCESSING":
      return { text: "Converting to USDC on Solana.", done: false, ok: true };
    case "SUCCESS":
      return {
        text: `Done: ${amountOut ? `${amountOut} USDC` : "your USDC"} arrived in your Solana wallet.`,
        done: true,
        ok: true,
      };
    case "INCOMPLETE_DEPOSIT":
      return {
        text: "Less than the quoted amount arrived. Send the rest to the same address, or contact Aurora support for a refund.",
        done: true,
        ok: false,
      };
    case "REFUNDED":
      return {
        text: "The conversion failed, so the deposit went back to your refund address.",
        done: true,
        ok: false,
      };
    case "FAILED":
      return {
        text: "The conversion failed. Contact Aurora support with the deposit address.",
        done: true,
        ok: false,
      };
    default:
      return { text: "Waiting for your deposit.", done: false, ok: true };
  }
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = (await response.json().catch(() => null)) as { message?: string } | null;
  if (!response.ok) throw new Error(body?.message ?? `Aurora answered ${response.status}`);
  return body as T;
}

export async function fetchTokens(key: string): Promise<AuroraToken[]> {
  const body = await call<{ tokens: AuroraToken[] } | AuroraToken[]>(
    `${AURORA_API}/api/tokens/${key}`,
  );
  return Array.isArray(body) ? body : body.tokens;
}

export async function fetchQuote(key: string, input: QuoteInput): Promise<Quote> {
  const body = await call<{ quote: Quote }>(`${AURORA_API}/api/quote/${key}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(quoteRequest(input)),
  });
  return body.quote;
}

/**
 * The record for `depositAddress`, looked up by the user's Solana wallet and
 * then by their refund address (the docs don't say which one Aurora files it
 * under).
 */
export async function fetchDeposit(
  key: string,
  wallets: string[],
  depositAddress: string,
): Promise<DepositRecord | null> {
  for (const wallet of wallets) {
    const body = await call<DepositRecord[] | { data: DepositRecord[] }>(
      `${AURORA_API}/api/transactions/${key}?walletAddress=${encodeURIComponent(wallet)}`,
    );
    const list = Array.isArray(body) ? body : (body.data ?? []);
    const found = list.find(
      (d) => d.depositAddress?.toLowerCase() === depositAddress.toLowerCase(),
    );
    if (found) return found;
  }
  return null;
}
