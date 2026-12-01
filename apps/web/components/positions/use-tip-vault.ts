"use client";

import type { Address } from "@solana/kit";
import { findTipVaultAddress } from "@ramphub-perp/sdk";
import { useEffect, useState } from "react";

import { config } from "@/lib/config";
import { getRpc } from "@/lib/rpc";

/** The policy's tip vault balance in lamports (refreshed every ten seconds). */
export function useTipVault(policy: Address): number | null {
  const [lamports, setLamports] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const vault = (await findTipVaultAddress(policy, config.programId)).address;
      const { value } = await getRpc().getBalance(vault, { commitment: "confirmed" }).send();
      if (!cancelled) setLamports(Number(value));
    };
    void load().catch(() => undefined);
    const timer = setInterval(() => void load().catch(() => undefined), 10_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [policy]);
  return lamports;
}
