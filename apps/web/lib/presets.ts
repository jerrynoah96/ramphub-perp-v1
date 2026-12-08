/**
 * Protection styles. A preset turns the trader's choices (side, entry, start
 * leverage, stop, take-profit) into checkpoints for one market, then lowers
 * any zone the program would reject to the highest safe multiplier, so a
 * preset always passes the same validation the program runs (D-014).
 */

import {
  MAX_CHECKPOINTS,
  DEFAULT_RECOVERY_BUFFER_BPS,
  DEFAULT_SAFETY_MARGIN_BPS,
  MIN_MULTIPLIER,
  SUGGESTION_STEP,
  collectViolations,
  newCurve,
  validate,
  zoneSafe,
  type Checkpoint,
  type Curve,
  type CurveParams,
  type MarketRisk,
  type Side,
  type ZoneViolation,
} from "@ramphub-perp/curve-math";

/** Leverage changes only at the owner's marks, so there is no rebalancing band (D-051). */
const BAND_BPS = 0;

export type PresetStyle = "conservative" | "balanced" | "aggressive";

export const PRESET_STYLES: PresetStyle[] = ["conservative", "balanced", "aggressive"];

export interface TradeInputs {
  side: Side;
  /** Prices in market ticks. */
  entry: bigint;
  stop: bigint;
  /** `0n` = none. */
  takeProfit: bigint;
  /** Hundredths of leverage. */
  startMultiplier: number;
  risk: MarketRisk;
}

interface Shape {
  /** Down checkpoints: share of the way to the stop, and share of start leverage. */
  down: [number, number][];
  /** Up checkpoints: distance as a share of the stop distance, and leverage share. */
  up: [number, number][];
  /** Pullback trigger (bps below the peak) and cap as a share of start leverage. */
  pullback: [number, number] | null;
  summary: string;
}

export const PRESET_SHAPES: Record<PresetStyle, Shape> = {
  conservative: {
    down: [
      [0.25, 0.7],
      [0.5, 0.45],
      [0.75, 0.25],
    ],
    up: [
      [0.5, 1.1],
      [1, 1.25],
    ],
    pullback: [100, 0.6],
    summary:
      "Cuts leverage early and often as price goes against you; adds a little as it goes your way.",
  },
  balanced: {
    down: [
      [0.3, 0.7],
      [0.6, 0.4],
    ],
    up: [
      [0.5, 1.2],
      [1, 1.4],
      [1.5, 1.6],
    ],
    pullback: [150, 0.8],
    summary: "Cuts leverage twice before your stop; raises it as the trade goes your way.",
  },
  aggressive: {
    down: [[0.5, 0.6]],
    up: [
      [0.4, 1.25],
      [0.8, 1.5],
      [1.2, 1.75],
      [1.6, 2],
    ],
    pullback: null,
    summary: "Cuts leverage once before your stop; raises it fast as the trade goes your way.",
  },
};

export const PRESET_LABELS: Record<PresetStyle, string> = {
  conservative: "Conservative",
  balanced: "Balanced",
  aggressive: "Aggressive",
};

/**
 * What the trader picks in the ticket: a preset, or "off" for no levels at
 * all, so leverage never changes and the trade runs like a normal one with
 * its stop (D-051).
 */
export type ProtectionStyle = "off" | PresetStyle;

export const PROTECTION_STYLES: ProtectionStyle[] = ["off", ...PRESET_STYLES];

export const PROTECTION_LABELS: Record<ProtectionStyle, string> = {
  off: "Off",
  ...PRESET_LABELS,
};

/** One line on what a style does, shown under the choice. */
export function protectionSummary(style: ProtectionStyle, leverage: string): string {
  return style === "off"
    ? `Leverage stays at ${leverage} until you close, like a normal trade. Your stop still protects you.`
    : PRESET_SHAPES[style].summary;
}

/** "Off": the trade's settings with no levels, so leverage never changes. */
export function plainParams(inputs: TradeInputs): CurveParams {
  return {
    side: inputs.side,
    entryPrice: inputs.entry,
    startMultiplier: inputs.startMultiplier,
    stopPrice: inputs.stop,
    takeProfitPrice: inputs.takeProfit,
    checkpoints: [],
    recoveryBufferBps: DEFAULT_RECOVERY_BUFFER_BPS,
    bandBps: BAND_BPS,
    safetyMarginBps: DEFAULT_SAFETY_MARGIN_BPS,
    pullback: null,
  };
}

/** Round to the 0.1x grid the program suggests on, within market limits. */
export function snapMultiplier(hundredths: number, max: number): number {
  const snapped = Math.round(hundredths / SUGGESTION_STEP) * SUGGESTION_STEP;
  return Math.min(Math.max(snapped, MIN_MULTIPLIER), max);
}

function offset(side: Side, from: bigint, distance: bigint, adverse: boolean): bigint {
  const down = (side === "long") === adverse;
  return down ? from - distance : from + distance;
}

function scaled(value: bigint, share: number): bigint {
  return (value * BigInt(Math.round(share * 10_000))) / 10_000n;
}

export interface Preset {
  style: PresetStyle;
  params: CurveParams;
  /** The start leverage is too high for this curve; this is the safe one. */
  safeStartMultiplier: number | null;
  /**
   * The take-profit is farther than the boost steps can safely reach; this
   * is the farthest one that works with this style (or remove it).
   */
  reachableTakeProfit: bigint | null;
}

/** The checkpoint whose zone a violation describes (`null` for the start zone). */
export function zoneCheckpoint(
  curve: Curve,
  params: CurveParams,
  violation: ZoneViolation,
): Checkpoint | null {
  if (violation.zoneKind.kind === "start") return null;
  const list = violation.zoneKind.kind === "down" ? curve.adverse : curve.favourable;
  const ordered = list[violation.zoneKind.level - 1];
  return params.checkpoints.find((c) => c.price === ordered?.price) ?? null;
}

/** The start zone's violation in `params`, if any. */
function startViolation(params: CurveParams, risk: MarketRisk): ZoneViolation | null {
  const curve = newCurve(params);
  if (!curve.ok) return null;
  const violations = collectViolations(curve.value, risk);
  if (!violations.ok) return null;
  return violations.value.find((v) => v.zoneKind.kind === "start") ?? null;
}

/**
 * Lower every unsafe zone to its suggested multiplier, dropping checkpoints
 * no multiplier can make safe (and boosts that would end at or below the
 * start). The start zone is the trader's own choice and is left alone; its
 * safe multiplier is returned when it is too high.
 */
export function makeSafe(
  params: CurveParams,
  risk: MarketRisk,
): CurveParams & { safeStartMultiplier: number | null } {
  const current = { ...params, checkpoints: params.checkpoints.map((c) => ({ ...c })) };
  for (let round = 0; round < 64; round++) {
    const curve = newCurve(current);
    if (!curve.ok) break;
    const violations = collectViolations(curve.value, risk);
    if (!violations.ok) break;
    // Map every violation before changing anything: removing a checkpoint
    // renumbers the zones after it.
    const fixes = violations.value
      .map((violation) => ({
        violation,
        checkpoint: zoneCheckpoint(curve.value, current, violation),
      }))
      .filter((fix) => fix.checkpoint !== null);
    if (fixes.length === 0) break;
    const removed = new Set<Checkpoint>();
    for (const { violation, checkpoint } of fixes) {
      const up = (current.side === "long") === checkpoint!.price > current.entryPrice;
      const suggested = violation.suggestedMultiplier;
      // A boost lowered to the start leverage or below would boost nothing.
      if (suggested >= MIN_MULTIPLIER && (!up || suggested > current.startMultiplier)) {
        checkpoint!.multiplier = Math.min(checkpoint!.multiplier, suggested);
      } else {
        removed.add(checkpoint!);
      }
    }
    current.checkpoints = current.checkpoints.filter((c) => !removed.has(c));
  }
  if (
    current.pullback &&
    !current.checkpoints.some((c) => (current.side === "long") === c.price > current.entryPrice)
  ) {
    current.pullback = null;
  }
  const start = startViolation(current, risk);
  return {
    ...current,
    safeStartMultiplier: start ? start.suggestedMultiplier || MIN_MULTIPLIER : null,
  };
}

/**
 * The farthest price a zone starting at `near` can reach with `multiplier`
 * and still pass the program's zone check (sized at its far edge), searched
 * up to `limit`. Returns `near` when not even one tick is safe.
 */
export function farthestSafe(
  side: Side,
  near: bigint,
  limit: bigint,
  multiplier: number,
  risk: MarketRisk,
): bigint {
  const safe = (far: bigint) =>
    zoneSafe(
      side,
      {
        index: 0,
        kind: { kind: "up", level: 1 },
        multiplier,
        low: side === "long" ? near : far,
        high: side === "long" ? far : near,
        sizingPrice: far,
        adverseBoundary: near,
      },
      multiplier,
      BAND_BPS,
      DEFAULT_SAFETY_MARGIN_BPS,
      risk,
    );
  const step = side === "long" ? 1n : -1n;
  if (!safe(near + step)) return near;
  if (safe(limit)) return limit;
  // `lo` is safe, `hi` is not; both measured as distance from `near`.
  let lo = 1n;
  let hi = side === "long" ? limit - near : near - limit;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (safe(near + step * mid)) lo = mid;
    else hi = mid;
  }
  return near + step * lo;
}

/** Strictly closer to `entry` than `b`, in the favourable direction. */
const nearer = (side: Side, a: bigint, b: bigint) => (side === "long" ? a < b : a > b);

export function buildPreset(style: PresetStyle, inputs: TradeInputs): Preset {
  const shape = PRESET_SHAPES[style];
  const { side, entry, stop, takeProfit, startMultiplier, risk } = inputs;
  const max = risk.maxMultiplier;
  const distance = entry > stop ? entry - stop : stop - entry;
  const seen = new Set<bigint>();
  const checkpoints: Checkpoint[] = [];
  let reachableTakeProfit: bigint | null = null;
  const add = (price: bigint, multiplier: number) => {
    if (price <= 0n || price === entry || seen.has(price)) return false;
    seen.add(price);
    checkpoints.push({ price, multiplier: snapMultiplier(multiplier, max) });
    return true;
  };
  for (const [share, lev] of shape.down) {
    add(offset(side, entry, scaled(distance, share), true), startMultiplier * lev);
  }

  if (takeProfit === 0n) {
    // No take-profit: the top zone is unbounded and checked in relative form.
    for (const [share, lev] of shape.up) {
      add(offset(side, entry, scaled(distance, share), false), startMultiplier * lev);
    }
  } else {
    // A ladder to the take-profit: each zone sized at its far edge must
    // survive a fall back to its near edge, so no step is wider than its
    // leverage allows. The start zone begins at the first down checkpoint.
    const downs = checkpoints.map((c) => c.price);
    let near = downs.length ? downs.reduce((a, b) => (nearer(side, a, b) ? b : a)) : stop;
    let multiplier = startMultiplier;
    let previous = entry;
    for (let level = 0; ; level++) {
      const limit = farthestSafe(side, near, takeProfit, multiplier, risk);
      if (limit === takeProfit) break;
      if (checkpoints.length >= MAX_CHECKPOINTS) {
        reachableTakeProfit = limit;
        break;
      }
      const [share, lev] = shape.up[Math.min(level, shape.up.length - 1)]!;
      const desired = offset(side, entry, scaled(distance, share), false);
      const price = level < shape.up.length && nearer(side, desired, limit) ? desired : limit;
      if (!nearer(side, previous, price) || !nearer(side, price, takeProfit)) break;
      const next = snapMultiplier(startMultiplier * lev, max);
      if (!add(price, next)) break;
      near = price;
      previous = price;
      multiplier = next;
    }
  }

  const hasUp = checkpoints.some((c) => (side === "long") === c.price > entry);
  const params: CurveParams = {
    side,
    entryPrice: entry,
    startMultiplier,
    stopPrice: stop,
    takeProfitPrice: takeProfit,
    checkpoints,
    recoveryBufferBps: DEFAULT_RECOVERY_BUFFER_BPS,
    bandBps: BAND_BPS,
    safetyMarginBps: DEFAULT_SAFETY_MARGIN_BPS,
    pullback:
      shape.pullback && hasUp
        ? {
            trigger: { kind: "bps", value: BigInt(shape.pullback[0]) },
            multiplier: snapMultiplier(startMultiplier * shape.pullback[1], max),
          }
        : null,
  };
  if (reachableTakeProfit !== null) {
    // Not reachable within the checkpoint limit: report it, keep the curve
    // as built (the caller offers to move or remove the take-profit).
    return { style, params, safeStartMultiplier: null, reachableTakeProfit };
  }
  const { safeStartMultiplier, ...safe } = makeSafe(params, risk);
  return { style, params: safe, safeStartMultiplier, reachableTakeProfit: null };
}

/** Highest start leverage (0.1x steps) for which `style` passes validation. */
export function maxSafeStart(style: ProtectionStyle, inputs: TradeInputs): number {
  let lo = MIN_MULTIPLIER / SUGGESTION_STEP;
  let hi = Math.floor(inputs.risk.maxMultiplier / SUGGESTION_STEP);
  const passes = (steps: number) => {
    const startMultiplier = steps * SUGGESTION_STEP;
    if (style === "off")
      return validate(plainParams({ ...inputs, startMultiplier }), inputs.risk).ok;
    const preset = buildPreset(style, { ...inputs, startMultiplier });
    return (
      preset.safeStartMultiplier === null &&
      preset.reachableTakeProfit === null &&
      validate(preset.params, inputs.risk).ok
    );
  };
  if (!passes(lo)) return 0;
  while (lo < hi) {
    const mid = lo + Math.ceil((hi - lo) / 2);
    if (passes(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo * SUGGESTION_STEP;
}
