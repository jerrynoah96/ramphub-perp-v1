/**
 * Mark prices seen while the app is open, per market, for the live charts.
 * Kept in memory (and the session) only; at most two hours per market.
 */

import { useSyncExternalStore } from "react";

export interface Sample {
  t: number;
  usd: number;
}

const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const KEY = "bp-prices";
const samples = new Map<string, Sample[]>();
const listeners = new Set<() => void>();
const EMPTY: Sample[] = [];
let restored = false;

function restore() {
  if (restored || typeof sessionStorage === "undefined") return;
  restored = true;
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? "{}") as Record<string, Sample[]>;
    for (const [symbol, list] of Object.entries(saved)) samples.set(symbol, list);
  } catch {
    // Nothing saved.
  }
}

function persist() {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(Object.fromEntries(samples)));
  } catch {
    // Storage full or unavailable: history lasts for this page.
  }
}

export function recordPrice(symbol: string, usd: number, t = Date.now()) {
  restore();
  if (!(usd > 0)) return;
  const list = samples.get(symbol) ?? [];
  const last = list.at(-1);
  // Same price within a few seconds adds nothing to the line.
  if (last && last.usd === usd && t - last.t < 10_000) return;
  const next = [...list.filter((s) => t - s.t < MAX_AGE_MS), { t, usd }];
  samples.set(symbol, next);
  persist();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePriceHistory(symbol: string | undefined): Sample[] {
  return useSyncExternalStore(
    subscribe,
    () => {
      restore();
      return (symbol && samples.get(symbol)) || EMPTY;
    },
    () => EMPTY,
  );
}
