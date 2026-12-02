/**
 * "Describe it": a trader's plain words turned into a curve (D-056). A small
 * built-in reader, no network: each clause is a condition (a move in %, a
 * dollar price, "every N%", a pullback from the top) and an action (a
 * leverage, add or remove some, halve, double, back to the start, close).
 * What it can't read is handed back word for word with examples, and the
 * result is an ordinary custom curve, checked like any other.
 */

import {
  DEFAULT_RECOVERY_BUFFER_BPS,
  DEFAULT_SAFETY_MARGIN_BPS,
  MAX_CHECKPOINTS,
  type CurveParams,
  type Side,
} from "@ramphub-perp/curve-math";

import { snapMultiplier } from "./presets";

export interface IntentContext {
  symbol: string;
  side: Side;
  entryUsd: number;
  stopUsd: number;
  /** `null` = no take-profit. */
  takeProfitUsd: number | null;
  /** Starting leverage, as a multiple (5 = 5x). */
  leverage: number;
  maxLeverage: number;
}

export interface IntentLevel {
  priceUsd: number;
  leverage: number;
}

export interface Intent {
  /** A new starting leverage, when the text sets one. */
  leverage: number | null;
  /** A new stop or take-profit, when the text sets one. */
  stopUsd: number | null;
  takeProfitUsd: number | null;
  levels: IntentLevel[];
  pullback: { bps: number; leverage: number } | null;
  /** "Keep it normal": no levels at all. */
  flat: boolean;
  /** Clauses it could not read, as typed. */
  unread: string[];
  /** What it changed or left out, in plain words. */
  notes: string[];
}

/** Shown when nothing could be read, and as tappable starters. */
export const INTENT_EXAMPLES = [
  "Halve my leverage every 3% it falls",
  "Drop to 2x if it falls 5%",
  "Add 1x every 4% up, max 10x",
  "If it gives back 2% from the top, go back to my starting leverage",
];

type Direction = "down" | "up";

/** How a clause changes leverage: to a level, or from the one before. */
type Action =
  | { kind: "to"; value: number }
  | { kind: "add"; value: number }
  | { kind: "times"; value: number }
  | { kind: "start" }
  | { kind: "close" };

interface Rule {
  priceUsd: number;
  action: Action;
}

const NUM = String.raw`(\d+(?:\.\d+)?)`;

const DOWN_WORDS = String.raw`falls?|fell|falling|drops?|dropped|dropping|dips?|dipped|goes down|go(?:es)? lower|moves? down|declines?|dumps?|sinks?|crash(?:es)?|is down|down|lower`;
const UP_WORDS = String.raw`rises?|rose|rising|goes up|go(?:es)? higher|moves? up|climbs?|pumps?|rall(?:y|ies)|jumps?|gains?|is up|up|higher`;
const ADVERSE_WORDS = String.raw`(?:goes|moves?|runs?|turns?) against me|against me|i'?m losing|in (?:a )?loss`;
const FAVOURABLE_WORDS = String.raw`(?:goes|moves?|runs?) (?:in )?my way|my way|in my favou?r|i'?m (?:winning|in profit)|in profit`;

/** Lower case, one spelling for percent and leverage, no thousands commas. */
function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/(\d),(\d{3})/g, "$1$2")
    .replace(/\s*(?:per ?cent|pct)\b/g, "%")
    .replace(/(\d)\s*(?:times|×)(?!\w)/g, "$1x")
    .replace(/(\d)\s*x\s*leverage/g, "$1x")
    .replace(/\s+/g, " ")
    .trim();
}

function clauses(text: string): string[] {
  return text
    .split(/[.;\n]|,(?!\d)|\b(?:and then|then|and|but|also)\b/)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

export function parseIntent(raw: string, ctx: IntentContext): Intent {
  const out: Intent = {
    leverage: null,
    stopUsd: null,
    takeProfitUsd: null,
    levels: [],
    pullback: null,
    flat: false,
    unread: [],
    notes: [],
  };
  const adverseDir: Direction = ctx.side === "long" ? "down" : "up";
  const favourableDir: Direction = adverseDir === "down" ? "up" : "down";
  const rules: Rule[] = [];
  /** Repeating rules, expanded once the stop and take-profit are known. */
  const repeats: { dir: Direction; stepPct: number; action: Action; cap: number | null }[] = [];
  // Set inside `read`; a holder so the type survives the closure.
  const wanted: { pullback: { bps: number; action: Action } | null } = { pullback: null };

  let globalCap: number | null = null;

  /**
   * Reads one clause. "needs-action" when it has a condition and nothing to
   * do yet ("if it falls 5%"): the next clause is read with it.
   */
  const read = (clause: string, last: boolean): "ok" | "needs-action" | "unread" => {
    let rest = clause;
    const take = (re: RegExp): RegExpMatchArray | null => {
      const m = rest.match(re);
      if (m) rest = rest.replace(m[0], " ");
      return m;
    };

    // "Keep it normal": no steps.
    if (
      /\b(?:no (?:changes?|steps?|curve)|(?:keep|leave) (?:it|my leverage|leverage)(?: the same| flat| constant| fixed| as it is)|normal (?:trade|perp)|don'?t change)\b/.test(
        clause,
      )
    ) {
      out.flat = true;
      return "ok";
    }

    const cap = take(
      new RegExp(
        String.raw`\b(?:max(?:imum)?(?: of)?|cap(?:ped)?(?: (?:it )?at)?|up to|no more than|at most|never (?:above|more than)|limit(?:ed)? to)\s*${NUM}\s*x`,
      ),
    );
    const capValue = cap ? Number(cap[1]) : null;
    if (cap && rest.replace(/\b(?:leverage|of|at|and|with|a|my)\b/g, "").trim() === "") {
      // "max 10x" on its own: for the rule before it, or everything.
      const previous = repeats.at(-1);
      if (previous) previous.cap = capValue;
      else globalCap = capValue;
      return "ok";
    }

    // A pullback from the best price since entry.
    const giveBack = rest.match(
      new RegExp(
        String.raw`\b(?:pulls?(?:ed)? ?back|gives? back|retrac\w*|(?:drops?|falls?|comes? (?:back )?down|dips?|slips?)(?: back)?)\s*(?:by\s*)?${NUM}\s*%\s*(?:from\s*(?:the|its|my)?\s*(?:top|high|peak|best(?: price)?)|off (?:the )?(?:top|high|peak))?`,
      ),
    );
    if (giveBack && /pull|give|retrac|top|high|peak|best/.test(giveBack[0])) {
      rest = rest.replace(giveBack[0], " ");
      const action = readAction(rest);
      if (!action && !last) return "needs-action";
      wanted.pullback = {
        bps: Math.round(Number(giveBack[1]) * 100),
        action: action ?? { kind: "start" },
      };
      return "ok";
    }
    if (/\bprotect (?:my )?(?:gains|profits?|winnings)\b/.test(clause) && !/%/.test(clause)) {
      wanted.pullback = {
        bps: 150,
        action: readAction(rest.replace(/protect \w+ \w+/, " ")) ?? { kind: "start" },
      };
      return "ok";
    }

    // "Every 3% it falls", "for each 2% down".
    const every = take(
      new RegExp(String.raw`\b(?:for )?(?:every|each)\s*(?:additional |further )?${NUM}\s*%`),
    );
    if (every) {
      const dir = direction(rest, adverseDir, favourableDir);
      const action = readAction(rest);
      if (dir && !action && !last) return "needs-action";
      if (dir && action && action.kind !== "close" && action.kind !== "start") {
        const signed =
          action.kind === "to" // "every 2% down, 1x": a step of 1x the obvious way
            ? { kind: "add" as const, value: dir === adverseDir ? -action.value : action.value }
            : action;
        repeats.push({ dir, stepPct: Number(every[1]), action: signed, cap: capValue });
        return "ok";
      }
      return "unread";
    }

    const isStop = /\b(?:stop(?:[- ]?loss)?|stop me out)\b/.test(clause);
    const isTarget = /\b(?:take[- ]?profit|tp|cash out|lock in|target)\b/.test(clause);

    // The condition: a move in %, or a dollar price.
    const pct =
      take(
        new RegExp(
          String.raw`\b(${DOWN_WORDS}|${UP_WORDS}|${ADVERSE_WORDS}|${FAVOURABLE_WORDS})\s*(?:by\s*|another\s*|more than\s*|over\s*)?${NUM}\s*%`,
        ),
      ) ??
      take(
        new RegExp(
          String.raw`${NUM}\s*%\s*(${DOWN_WORDS}|${UP_WORDS}|${ADVERSE_WORDS}|${FAVOURABLE_WORDS}|drop|fall|rise|move against me|move my way)`,
        ),
      );
    // "-3%", "+5%": signed moves from the entry.
    const signed = pct ? null : take(new RegExp(String.raw`(?:^|\s|at\s*)([+-])\s*${NUM}\s*%`));
    let priceUsd: number | null = null;
    if (signed) {
      const share = Number(signed[2]) / 100;
      priceUsd = ctx.entryUsd * (signed[1] === "-" ? 1 - share : 1 + share);
    } else if (pct) {
      const numberFirst = /^\d/.test(pct[1]!);
      const words = numberFirst ? pct[2]! : pct[1]!;
      const share = Number(numberFirst ? pct[1] : pct[2]) / 100;
      const dir = direction(words, adverseDir, favourableDir);
      if (dir) priceUsd = ctx.entryUsd * (dir === "down" ? 1 - share : 1 + share);
    } else {
      const dollar = take(new RegExp(String.raw`(?:\$\s*${NUM}|\b${NUM}\s*(?:usd|dollars?)\b)`));
      if (dollar) priceUsd = Number(dollar[1] ?? dollar[2]);
      else if (isStop || isTarget) {
        // "stop at 8%", "take profit at 20%": that far from entry on its side.
        const bare = take(new RegExp(String.raw`${NUM}\s*%`));
        if (bare) {
          const share = Number(bare[1]) / 100;
          const dir = isStop ? adverseDir : favourableDir;
          priceUsd = ctx.entryUsd * (dir === "down" ? 1 - share : 1 + share);
        }
      }
    }

    const action = readAction(rest);
    if (priceUsd !== null && (isStop || isTarget || action?.kind === "close")) {
      const adverse = isStop || (!isTarget && isAdverse(priceUsd, ctx));
      if (adverse) out.stopUsd = priceUsd;
      else out.takeProfitUsd = priceUsd;
      return "ok";
    }
    if (priceUsd !== null && action) {
      rules.push({ priceUsd, action });
      return "ok";
    }
    if (priceUsd !== null) return last ? "unread" : "needs-action";
    // "Start at 10x", "use 8x": the opening leverage.
    // Never from a clause with a price or move in it that wasn't read.
    if (action?.kind === "to" && !/\b(?:if|when|once|after)\b|[%$]/.test(clause)) {
      out.leverage = action.value;
      return "ok";
    }
    return "unread";
  };

  const list = clauses(normalise(raw));
  let pending: string | null = null;
  list.forEach((clause, i) => {
    const last = i === list.length - 1;
    if (pending !== null) {
      const joined = `${pending} ${clause}`;
      const result = read(joined, last);
      if (result === "ok") {
        pending = null;
        return;
      }
      if (result === "needs-action") {
        // Two conditions in a row: the first one had nothing to do.
        out.unread.push(pending);
        pending = clause;
        return;
      }
      out.unread.push(pending);
      pending = null;
    }
    const result = read(clause, last);
    if (result === "needs-action") pending = clause;
    else if (result === "unread") out.unread.push(clause);
  });
  if (pending !== null) {
    if (read(pending, true) !== "ok") out.unread.push(pending);
  }

  // Settings first: levels are checked against the stop and take-profit in force.
  if (out.leverage !== null)
    out.leverage = clamp(out.leverage, ctx, out.notes, "Your starting leverage");
  const start = out.leverage ?? ctx.leverage;
  const stop = out.stopUsd ?? ctx.stopUsd;
  const target = out.takeProfitUsd ?? ctx.takeProfitUsd;
  if (out.stopUsd !== null && !isAdverse(out.stopUsd, ctx)) {
    out.notes.push(
      `A stop has to be on the losing side of your entry; kept your stop at $${usd(ctx.stopUsd)}.`,
    );
    out.stopUsd = null;
  }

  if (out.flat) {
    return { ...out, levels: [], pullback: null };
  }

  for (const repeat of repeats) {
    const sign = repeat.dir === "down" ? -1 : 1;
    const adverse = repeat.dir === adverseDir;
    const limit = adverse ? stop : target;
    let lev = start;
    for (let k = 1; k <= MAX_CHECKPOINTS; k++) {
      const price = ctx.entryUsd * (1 + (sign * (k * repeat.stepPct)) / 100);
      if (price <= 0) break;
      if (limit !== null && (repeat.dir === "down" ? price <= limit : price >= limit)) break;
      const next = apply(repeat.action, lev, start);
      const bounded = Math.min(next, repeat.cap ?? globalCap ?? Infinity, ctx.maxLeverage);
      if (bounded < 1) break;
      if (Math.abs(bounded - lev) < 0.05) break;
      rules.push({ priceUsd: price, action: { kind: "to", value: bounded } });
      lev = bounded;
      if (bounded === (repeat.cap ?? globalCap) || bounded === ctx.maxLeverage || bounded === 1)
        break;
    }
  }

  // Each side in order from the entry outward; a relative step builds on
  // the one before it.
  for (const adverse of [true, false]) {
    const own = rules
      .filter((r) => isAdverse(r.priceUsd, ctx) === adverse && r.priceUsd !== ctx.entryUsd)
      .sort((a, b) => Math.abs(a.priceUsd - ctx.entryUsd) - Math.abs(b.priceUsd - ctx.entryUsd));
    let lev = start;
    for (const rule of own) {
      if (adverse && !beforeStop(rule.priceUsd, stop, ctx)) {
        out.notes.push(
          `Left out the step at $${usd(rule.priceUsd)}: it's past your stop at $${usd(stop)}.`,
        );
        continue;
      }
      if (!adverse && target !== null && !beforeTarget(rule.priceUsd, target, ctx)) {
        out.notes.push(
          `Left out the step at $${usd(rule.priceUsd)}: it's past your take-profit at $${usd(target)}.`,
        );
        continue;
      }
      const wanted = Math.min(apply(rule.action, lev, start), globalCap ?? Infinity);
      const value = clamp(wanted, ctx, out.notes, `The step at $${usd(rule.priceUsd)}`);
      if (out.levels.some((l) => Math.abs(l.priceUsd - rule.priceUsd) < 1e-9)) continue;
      out.levels.push({ priceUsd: rule.priceUsd, leverage: value });
      lev = value;
    }
  }
  if (out.levels.length > MAX_CHECKPOINTS) {
    out.notes.push(
      `A curve holds at most ${MAX_CHECKPOINTS} steps; kept the ${MAX_CHECKPOINTS} nearest your entry.`,
    );
    out.levels = out.levels
      .sort((a, b) => Math.abs(a.priceUsd - ctx.entryUsd) - Math.abs(b.priceUsd - ctx.entryUsd))
      .slice(0, MAX_CHECKPOINTS);
  }

  const pullback = wanted.pullback;
  if (pullback) {
    if (!out.levels.some((l) => !isAdverse(l.priceUsd, ctx))) {
      out.notes.push(
        "Pullback protection only switches on once a boost step is reached, so it was left out. Add one, like “add 1x every 4% up”.",
      );
    } else {
      const value = clamp(
        apply(pullback.action, start, start),
        ctx,
        out.notes,
        "The pullback leverage",
      );
      out.pullback = { bps: Math.min(Math.max(pullback.bps, 1), 5_000), leverage: value };
    }
  }
  return out;
}

/** The direction a phrase describes, in price terms. */
function direction(phrase: string, adverse: Direction, favourable: Direction): Direction | null {
  if (new RegExp(String.raw`\b(?:${ADVERSE_WORDS})`).test(phrase)) return adverse;
  if (new RegExp(String.raw`\b(?:${FAVOURABLE_WORDS})`).test(phrase)) return favourable;
  if (new RegExp(String.raw`\b(?:${DOWN_WORDS}|drop|fall)\b`).test(phrase)) return "down";
  if (new RegExp(String.raw`\b(?:${UP_WORDS}|rise)\b`).test(phrase)) return "up";
  return null;
}

/** What a clause (with its condition taken out) does to leverage. */
function readAction(text: string): Action | null {
  const t = ` ${text} `;
  const rel = (re: RegExp) => t.match(re);
  let m: RegExpMatchArray | null;
  if (
    !/\d\s*x|half|halve|quarter|third|double|twice|triple|leverage|start/.test(t) &&
    /\b(?:close|exit|get out|sell (?:it|everything|all)|stop me out)\b/.test(t)
  ) {
    return { kind: "close" };
  }
  if (
    (m = rel(
      new RegExp(
        String.raw`(?:\bby|\badd(?:ing)?|\bplus|\+|\banother|\bextra|\bincrease(?: it)? by|\braise(?: it)? by|\bbump(?: it)? by)\s*${NUM}\s*x`,
      ),
    ))
  ) {
    const down = /\b(?:cut|reduce|lower|drop|decrease|trim|take off|remove|minus)\b/.test(t);
    return { kind: "add", value: down ? -Number(m[1]) : Number(m[1]) };
  }
  if ((m = rel(new RegExp(String.raw`(?:\bminus|\bless|\bremove|\btake off|-)\s*${NUM}\s*x`)))) {
    return { kind: "add", value: -Number(m[1]) };
  }
  if ((m = rel(new RegExp(String.raw`${NUM}\s*x (?:more|higher)`))))
    return { kind: "add", value: Number(m[1]) };
  if ((m = rel(new RegExp(String.raw`${NUM}\s*x (?:less|lower)`))))
    return { kind: "add", value: -Number(m[1]) };
  if ((m = rel(new RegExp(String.raw`${NUM}\s*x`)))) return { kind: "to", value: Number(m[1]) };
  if (
    /\b(?:back to|return to|go back to|reset to)\s*(?:my |the )?(?:start(?:ing)?|original|initial|opening)\b/.test(
      t,
    )
  ) {
    return { kind: "start" };
  }
  if (/\bhal(?:f|ve|ves|ving)\b/.test(t)) return { kind: "times", value: 0.5 };
  if (/\bquarter\b/.test(t)) return { kind: "times", value: 0.25 };
  if (/\bthird\b/.test(t)) return { kind: "times", value: 1 / 3 };
  if (/\b(?:double|twice)\b/.test(t)) return { kind: "times", value: 2 };
  if (/\btriple\b/.test(t)) return { kind: "times", value: 3 };
  if (
    (m = rel(
      new RegExp(
        String.raw`\b(?:cut|reduce|lower|drop|trim|decrease)\w*\s*(?:it|leverage|my leverage)?\s*(?:by\s*)?${NUM}\s*%`,
      ),
    ))
  ) {
    return { kind: "times", value: Math.max(0, 1 - Number(m[1]) / 100) };
  }
  if (
    (m = rel(
      new RegExp(
        String.raw`\b(?:increase|raise|boost|grow|add)\w*\s*(?:it|leverage|my leverage)?\s*(?:by\s*)?${NUM}\s*%`,
      ),
    ))
  ) {
    return { kind: "times", value: 1 + Number(m[1]) / 100 };
  }
  if (/\b(?:close|exit|get out|sell (?:it|everything|all))\b/.test(t)) return { kind: "close" };
  return null;
}

function apply(action: Action, previous: number, start: number): number {
  switch (action.kind) {
    case "to":
      return action.value;
    case "add":
      return previous + action.value;
    case "times":
      return previous * action.value;
    case "start":
      return start;
    case "close":
      return previous;
  }
}

function clamp(value: number, ctx: IntentContext, notes: string[], what: string): number {
  if (value > ctx.maxLeverage) {
    notes.push(`${what} was set to ${ctx.symbol}'s maximum, ${ctx.maxLeverage}x.`);
    return ctx.maxLeverage;
  }
  if (value < 1) {
    notes.push(`${what} was set to 1x, the lowest possible.`);
    return 1;
  }
  return Math.round(value * 10) / 10;
}

function isAdverse(priceUsd: number, ctx: IntentContext): boolean {
  return ctx.side === "long" ? priceUsd < ctx.entryUsd : priceUsd > ctx.entryUsd;
}

function beforeStop(priceUsd: number, stop: number, ctx: IntentContext): boolean {
  return ctx.side === "long" ? priceUsd > stop : priceUsd < stop;
}

function beforeTarget(priceUsd: number, target: number, ctx: IntentContext): boolean {
  return ctx.side === "long" ? priceUsd < target : priceUsd > target;
}

function usd(value: number): string {
  return value >= 100 ? value.toFixed(2) : value.toPrecision(4);
}

/** Whether the text gave anything to build. */
export function understoodAnything(intent: Intent): boolean {
  return (
    intent.flat ||
    intent.levels.length > 0 ||
    intent.pullback !== null ||
    intent.leverage !== null ||
    intent.stopUsd !== null ||
    intent.takeProfitUsd !== null
  );
}

/** The intent as curve parameters, prices in ticks through `toTicks`. */
export function intentParams(
  intent: Intent,
  ctx: IntentContext,
  toTicks: (usd: number) => bigint,
): CurveParams {
  const max = ctx.maxLeverage * 100;
  const start = snapMultiplier(Math.round((intent.leverage ?? ctx.leverage) * 100), max);
  const seen = new Set<bigint>();
  const entry = toTicks(ctx.entryUsd);
  const checkpoints = [];
  for (const level of intent.levels) {
    const price = toTicks(level.priceUsd);
    if (price <= 0n || price === entry || seen.has(price)) continue;
    seen.add(price);
    checkpoints.push({ price, multiplier: snapMultiplier(Math.round(level.leverage * 100), max) });
  }
  const stop = intent.stopUsd ?? ctx.stopUsd;
  const target = intent.takeProfitUsd ?? ctx.takeProfitUsd;
  return {
    side: ctx.side,
    entryPrice: entry,
    startMultiplier: start,
    stopPrice: toTicks(stop),
    takeProfitPrice: target === null ? 0n : toTicks(target),
    checkpoints,
    recoveryBufferBps: DEFAULT_RECOVERY_BUFFER_BPS,
    bandBps: 0,
    safetyMarginBps: DEFAULT_SAFETY_MARGIN_BPS,
    pullback: intent.pullback
      ? {
          trigger: { kind: "bps", value: BigInt(intent.pullback.bps) },
          multiplier: snapMultiplier(Math.round(intent.pullback.leverage * 100), max),
        }
      : null,
  };
}
