"use client";

import type { Address } from "@solana/kit";
import {
  estimateEquity,
  findPolicyAddresses,
  traderBaseLots,
  type StubTrader,
} from "@ramphub-perp/sdk";
import { useCallback, useEffect, useState } from "react";

import { config } from "@/lib/config";
import type { Market } from "@/lib/market";
import { loadPolicy, loadStubTrader, stubEquity, type PolicyDetail } from "@/lib/policies";
import { decodeBase64, getRpc } from "@/lib/rpc";

export interface VenueState {
  baseLots: bigint;
  equity: bigint;
  /** The simulated venue's native floor (local network only). */
  stub: StubTrader | null;
}

export interface PositionData {
  detail: PolicyDetail | null;
  market: Market | null;
  venue: VenueState | null;
  loading: boolean;
  error: string | null;
  notFound: boolean;
  refresh: () => void;
}

async function venueState(detail: PolicyDetail, market: Market): Promise<VenueState> {
  const { policy } = detail;
  if (market.venue === "stub") {
    const keys = await findPolicyAddresses(policy.owner, policy.policyId, config.programId);
    const stub = await loadStubTrader(keys.authority);
    if (!stub) return { baseLots: 0n, equity: policy.lastEquity, stub: null };
    return {
      baseLots: stub.baseLots,
      equity: stubEquity(stub, market.markPriceTicks, market.tickSize),
      stub,
    };
  }
  // Phoenix: the child trader's position; equity estimated from the last step
  // (the program reads it exactly from Phoenix's margin view on every step).
  const { value } = await getRpc()
    .getAccountInfo(policy.childTrader, { encoding: "base64" })
    .send();
  const baseLots = value ? traderBaseLots(decodeBase64(value.data), policy.assetId) : 0n;
  return {
    baseLots,
    equity: estimateEquity({ ...policy, positionBaseLots: baseLots }, market.markPriceTicks),
    stub: null,
  };
}

/** A policy, its market and its venue account, refreshed every three seconds. */
export function usePosition(address: Address, markets: Market[] | undefined): PositionData {
  const [detail, setDetail] = useState<PolicyDetail | null>(null);
  const [market, setMarket] = useState<Market | null>(null);
  const [venue, setVenue] = useState<VenueState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    // One read at a time: on a slow or rate-limited RPC, reads that pile up
    // only make the next ones slower.
    let busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const next = await loadPolicy(address);
        if (cancelled) return;
        setLoaded(true);
        if (!next) {
          setNotFound(true);
          return;
        }
        setNotFound(false);
        const found = markets?.find((m) => m.address === next.policy.market) ?? null;
        const state = found ? await venueState(next, found) : null;
        if (cancelled) return;
        setDetail(next);
        setMarket(found);
        setVenue(state);
        setError(null);
      } catch (reason) {
        if (!cancelled) {
          setLoaded(true);
          setError((reason as Error).message);
        }
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = setInterval(() => document.visibilityState === "visible" && void load(), 3_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [address, markets, tick]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);
  return { detail, market, venue, loading: !loaded, error, notFound, refresh };
}
