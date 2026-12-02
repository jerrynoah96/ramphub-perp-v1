"use client";

import { ArrowRight, Check, Copy, Loader2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { toast } from "sonner";

import {
  SOURCE_CHAINS,
  fetchDeposit,
  fetchQuote,
  fetchTokens,
  sourceTokens,
  statusText,
  toUnits,
  validRefundAddress,
  type AuroraToken,
  type DepositStatus,
  type Quote,
} from "@/lib/aurora";
import { config } from "@/lib/config";

import { Button } from "./ui/button";
import { cn, focusRing } from "./ui/cn";

const fieldClass = cn(
  "h-10 w-full rounded-md border border-input bg-background px-3 text-sm",
  focusRing,
);

/**
 * "From another chain": send a token on its own chain, receive USDC on Solana
 * in this wallet, through Aurora Intents (D-057). The app only asks Aurora for
 * a deposit address and shows its progress; it never holds the funds.
 */
export function CrossChainDeposit({ recipient, appKey }: { recipient: string; appKey: string }) {
  const id = useId();
  const [tokens, setTokens] = useState<AuroraToken[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [chain, setChain] = useState("base");
  const [symbol, setSymbol] = useState("USDC");
  const [amount, setAmount] = useState("");
  const [refundTo, setRefundTo] = useState("");
  const [estimate, setEstimate] = useState<Quote | null>(null);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const [deposit, setDeposit] = useState<(Quote & { symbol: string; chainName: string }) | null>(
    null,
  );
  const [requesting, setRequesting] = useState(false);
  const [status, setStatus] = useState<{ status: DepositStatus | null; out?: string }>({
    status: null,
  });
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchTokens(appKey).then(
      (list) => !cancelled && setTokens(list),
      (error: unknown) => !cancelled && setLoadError((error as Error).message),
    );
    return () => {
      cancelled = true;
    };
  }, [appKey]);

  const chainInfo = SOURCE_CHAINS.find((c) => c.id === chain)!;
  const offered = useMemo(() => (tokens ? sourceTokens(tokens, chain) : []), [tokens, chain]);
  const token = offered.find((t) => t.symbol === symbol) ?? offered[0] ?? null;
  const units = token ? toUnits(amount, token.decimals) : null;
  const refundOk = validRefundAddress(chain, refundTo);

  // A live estimate while typing (Aurora's "dry" quote: no address is made).
  useEffect(() => {
    if (!token || !units || deposit) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      fetchQuote(appKey, {
        origin: token,
        amount: units,
        recipient,
        // An estimate only: until the user's refund address is valid, a
        // well-formed stand-in; the real request always uses theirs.
        refundTo: refundOk ? refundTo : ESTIMATE_REFUND[chainInfo.address],
        dry: true,
      }).then(
        (quote) => {
          if (cancelled) return;
          setEstimate(quote);
          setEstimateError(null);
        },
        (error: unknown) => {
          if (cancelled) return;
          setEstimate(null);
          setEstimateError((error as Error).message);
        },
      );
    }, 500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [appKey, token, units, recipient, refundOk, refundTo, chainInfo.address, deposit]);

  // Progress, every 6 s, until Aurora reports an end.
  const done = statusText(status.status).done;
  useEffect(() => {
    if (!deposit?.depositAddress || done) return;
    const address = deposit.depositAddress;
    const timer = setInterval(() => {
      fetchDeposit(appKey, [recipient, refundTo.trim()], address).then(
        (record) => {
          if (!record) return;
          setStatus({ status: record.status, out: record.amountOutFormatted });
          if (record.status === "SUCCESS") {
            toast.success("USDC arrived", {
              description: `${record.amountOutFormatted ?? "Your"} USDC is in your Solana wallet.`,
            });
          }
        },
        () => undefined,
      );
    }, 6_000);
    return () => clearInterval(timer);
  }, [appKey, deposit, done, recipient, refundTo]);

  const request = async () => {
    if (!token || !units || !refundOk) return;
    setRequesting(true);
    try {
      const quote = await fetchQuote(appKey, {
        origin: token,
        amount: units,
        recipient,
        refundTo,
        dry: false,
      });
      if (!quote.depositAddress) throw new Error("Aurora didn't return a deposit address.");
      setDeposit({ ...quote, symbol: token.symbol, chainName: chainInfo.name });
      setStatus({ status: null });
    } catch (error) {
      toast.error("Couldn't get a deposit address", { description: (error as Error).message });
    } finally {
      setRequesting(false);
    }
  };

  if (loadError) {
    return (
      <p role="alert" className="text-sm">
        Deposits from other chains are unavailable right now ({loadError}). Try again later, or send
        USDC on Solana instead.
      </p>
    );
  }
  if (!tokens) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
        Loading supported chains...
      </p>
    );
  }

  if (deposit) {
    const progress = statusText(status.status, status.out);
    return (
      <div className="flex flex-col gap-3" data-testid="cross-chain-deposit">
        <p className="text-sm">
          Send exactly{" "}
          <b className="font-mono">
            {deposit.amountInFormatted} {deposit.symbol}
          </b>{" "}
          on <b>{deposit.chainName}</b> to this address:
        </p>
        <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
          <span className="text-xs text-muted-foreground">
            Deposit address · {deposit.chainName} · {deposit.symbol} only
          </span>
          <code className="break-all font-mono text-sm">{deposit.depositAddress}</code>
          {deposit.depositMemo && (
            <span className="text-xs">
              Memo (required): <code className="font-mono">{deposit.depositMemo}</code>
            </span>
          )}
          <Button
            variant="outline"
            className="self-start"
            onClick={() =>
              void navigator.clipboard.writeText(deposit.depositAddress!).then(
                () => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1_500);
                },
                () => undefined,
              )
            }
          >
            {copied ? (
              <Check className="h-4 w-4" aria-hidden />
            ) : (
              <Copy className="h-4 w-4" aria-hidden />
            )}
            {copied ? "Copied" : "Copy address"}
          </Button>
        </div>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-xs text-muted-foreground">
          <li>
            You&apos;ll receive about{" "}
            <span className="text-foreground">{deposit.amountOutFormatted} USDC</span> on Solana (at
            least {formatMin(deposit.minAmountOut)}), usually within{" "}
            {Math.max(1, Math.round(deposit.timeEstimate / 60))} min of the deposit confirming.
          </li>
          <li>
            Only {deposit.symbol} on {deposit.chainName}. Another token or network can be lost.
          </li>
          {deposit.deadline && (
            <li>Use this address before {new Date(deposit.deadline).toLocaleString()}.</li>
          )}
        </ul>
        <p
          role="status"
          aria-live="polite"
          className={cn(
            "flex items-center gap-2 rounded-md border p-2.5 text-sm",
            progress.ok ? "border-border" : "border-destructive/50 text-destructive",
          )}
        >
          {!progress.done && (
            <Loader2
              className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none"
              aria-hidden
            />
          )}
          {progress.done && progress.ok && <Check className="h-4 w-4 shrink-0" aria-hidden />}
          {progress.text}
        </p>
        <Button variant="ghost" className="self-start" onClick={() => setDeposit(null)}>
          Start another deposit
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3" data-testid="cross-chain-deposit">
      <div className="grid grid-cols-2 gap-2">
        <label
          className="flex flex-col gap-1 text-xs text-muted-foreground"
          htmlFor={`${id}-chain`}
        >
          From
          <select
            id={`${id}-chain`}
            className={fieldClass}
            value={chain}
            onChange={(e) => {
              setChain(e.target.value);
              setRefundTo("");
              setEstimate(null);
            }}
          >
            {SOURCE_CHAINS.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label
          className="flex flex-col gap-1 text-xs text-muted-foreground"
          htmlFor={`${id}-token`}
        >
          Token
          <select
            id={`${id}-token`}
            className={fieldClass}
            value={token?.symbol ?? ""}
            onChange={(e) => setSymbol(e.target.value)}
          >
            {offered.map((t) => (
              <option key={t.assetId} value={t.symbol}>
                {t.symbol}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground" htmlFor={`${id}-amount`}>
        Amount to send
        <input
          id={`${id}-amount`}
          inputMode="decimal"
          autoComplete="off"
          placeholder="0.00"
          className={cn(fieldClass, "font-mono")}
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </label>
      <p className="flex items-center gap-1.5 text-sm" aria-live="polite">
        {units && estimate ? (
          <>
            <ArrowRight className="h-4 w-4 text-muted-foreground" aria-hidden />
            You&apos;ll receive about{" "}
            <b className="font-mono">{estimate.amountOutFormatted} USDC</b> on Solana
          </>
        ) : units && estimateError ? (
          <span className="text-destructive">{estimateError}</span>
        ) : (
          <span className="text-muted-foreground">
            Enter an amount to see what arrives in your Solana wallet.
          </span>
        )}
      </p>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground" htmlFor={`${id}-refund`}>
        Your {chainInfo.name} address, for a refund if the conversion fails
        <input
          id={`${id}-refund`}
          autoComplete="off"
          spellCheck={false}
          placeholder={placeholderRefund(chainInfo.address)}
          className={cn(fieldClass, "font-mono")}
          value={refundTo}
          onChange={(e) => setRefundTo(e.target.value)}
        />
        {refundTo && !refundOk && (
          <span className="text-destructive">That isn&apos;t a {chainInfo.name} address.</span>
        )}
      </label>
      <Button disabled={!token || !units || !refundOk || requesting} onClick={() => void request()}>
        {requesting ? "Getting an address..." : "Get deposit address"}
      </Button>
      <p className="text-xs text-muted-foreground">
        Powered by Aurora Intents. It arrives as USDC in this Solana wallet:{" "}
        <code className="break-all font-mono">{recipient}</code>
        {config.cluster === "localnet" &&
          ". On this local test cluster it lands on Solana mainnet, not here."}
      </p>
    </div>
  );
}

/** Well-formed addresses Aurora accepts for an estimate ("dry" quote) only. */
const ESTIMATE_REFUND = {
  evm: "0x0000000000000000000000000000000000000001",
  tron: "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb",
  btc: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
} as const;

function placeholderRefund(kind: "evm" | "tron" | "btc"): string {
  if (kind === "tron") return "T...";
  if (kind === "btc") return "bc1...";
  return "0x...";
}

function formatMin(minAmountOut: string): string {
  const usdc = Number(minAmountOut) / 1_000_000;
  return `${usdc.toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC`;
}
