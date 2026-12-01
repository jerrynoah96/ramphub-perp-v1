"use client";

import type { Address } from "@solana/kit";
import { useCallback, useEffect, useState } from "react";

import { listPolicies, type PolicyEntry, type Source } from "@/lib/policies";

/** The owner's policies, refreshed every few seconds. */
export function usePolicies(owner: Address | null | undefined) {
  const [items, setItems] = useState<PolicyEntry[] | null>(null);
  const [source, setSource] = useState<Source>("indexer");
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!owner) return;
    let cancelled = false;
    const load = () =>
      listPolicies(owner).then(
        (result) => {
          if (cancelled) return;
          setItems(result.items);
          setSource(result.source);
          setError(null);
        },
        (reason: unknown) => !cancelled && setError((reason as Error).message),
      );
    void load();
    const timer = setInterval(load, 5_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [owner, tick]);
  const retry = useCallback(() => setTick((t) => t + 1), []);
  return { items: owner ? items : null, source, error, retry };
}
