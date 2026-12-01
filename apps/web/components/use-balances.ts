"use client";

import type { Address } from "@solana/kit";
import { associatedTokenAddress } from "@ramphub-perp/sdk";
import { useCallback, useEffect, useState } from "react";

import { getRpc } from "@/lib/rpc";

export interface Balances {
  sol: number | null;
  usdc: number | null;
}

/** The wallet's SOL and USDC, refreshed every five seconds. */
export function useBalances(owner: Address | null, mint: Address | undefined) {
  const [balances, setBalances] = useState<Balances>({ sol: null, usdc: null });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!owner || !mint) return;
    let cancelled = false;
    const load = async () => {
      const rpc = getRpc();
      const ata = await associatedTokenAddress(owner, mint);
      const [lamports, token] = await Promise.all([
        rpc.getBalance(owner, { commitment: "confirmed" }).send(),
        rpc
          .getTokenAccountBalance(ata, { commitment: "confirmed" })
          .send()
          .catch(() => null),
      ]);
      if (cancelled) return;
      setBalances({
        sol: Number(lamports.value) / 1e9,
        usdc: token ? Number(token.value.uiAmountString ?? "0") : 0,
      });
    };
    void load().catch(() => undefined);
    const timer = setInterval(() => void load().catch(() => undefined), 5_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [owner, mint, tick]);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  return { ...(owner && mint ? balances : { sol: null, usdc: null }), refresh };
}
