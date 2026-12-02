"use client";

import { formatUsd } from "@/lib/format";
import type { AccountId, ReplayFrame } from "@/lib/replay";

import { useElementWidth } from "../charts/use-element-width";
import { cn } from "../ui/cn";

export const ACCOUNTS: { id: AccountId; label: string; stroke: string; text: string }[] = [
  {
    id: "normal",
    label: "Normal perp",
    stroke: "stroke-muted-foreground",
    text: "text-muted-foreground",
  },
  { id: "protected", label: "Ramphub", stroke: "stroke-protect", text: "text-protect" },
  { id: "pullback", label: "Ramphub + pullback", stroke: "stroke-boost", text: "text-boost" },
];

const PAD = { left: 4, right: 56, top: 12, bottom: 22 };

/** The three accounts' money over the replay, drawn up to frame `index`. */
export function EquityChart({
  frames,
  index,
  startUsd,
  className,
}: {
  frames: ReplayFrame[];
  index: number;
  startUsd: number;
  className?: string;
}) {
  const [ref, measured] = useElementWidth<HTMLDivElement>();
  const W = Math.max(280, measured || 0);
  const H = 200;
  const values = frames.flatMap((f) => ACCOUNTS.map((a) => f.accounts[a.id].equity));
  // Scale to the accounts' range (with the starting money in view), not to $0.
  const high = Math.max(startUsd, ...values);
  const low = Math.min(startUsd, ...values);
  const pad = Math.max((high - low) * 0.08, startUsd * 0.02);
  const max = high + pad;
  const min = Math.max(0, low - pad);
  const last = Math.max(1, frames.length - 1);
  const x = (i: number) => PAD.left + (i / last) * (W - PAD.left - PAD.right);
  const y = (v: number) => PAD.top + (1 - (v - min) / (max - min)) * (H - PAD.top - PAD.bottom);
  const shown = frames.slice(0, index + 1);
  const date = (time: number) =>
    new Date(time * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const ticks = [low, startUsd, high].filter((v, i, all) => all.indexOf(v) === i);

  return (
    <div ref={ref} className={cn("w-full", className)}>
      <svg
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        className="block"
        role="img"
        aria-label="Money in each account over the replay"
      >
        {ticks.map((v) => (
          <g key={v}>
            <line
              x1={PAD.left}
              x2={W - PAD.right}
              y1={y(v)}
              y2={y(v)}
              className="stroke-border"
              strokeDasharray={v === startUsd ? "4 4" : undefined}
            />
            <text
              x={W - PAD.right + 6}
              y={y(v) + 4}
              className="fill-muted-foreground font-mono text-[11px]"
            >
              {formatUsd(v, { context: "compact" })}
            </text>
          </g>
        ))}
        {ACCOUNTS.map((account) => (
          <polyline
            key={account.id}
            points={shown.map((f, i) => `${x(i)},${y(f.accounts[account.id].equity)}`).join(" ")}
            fill="none"
            className={account.stroke}
            strokeWidth={account.id === "normal" ? 1.5 : 2}
            strokeLinejoin="round"
          />
        ))}
        <line
          x1={x(index)}
          x2={x(index)}
          y1={PAD.top}
          y2={H - PAD.bottom}
          className="stroke-foreground/30"
        />
        {frames.length > 1 && (
          <>
            <text x={PAD.left} y={H - 6} className="fill-muted-foreground font-mono text-[11px]">
              {date(frames[0]!.time)}
            </text>
            <text
              x={W - PAD.right}
              y={H - 6}
              textAnchor="end"
              className="fill-muted-foreground font-mono text-[11px]"
            >
              {date(frames.at(-1)!.time)}
            </text>
          </>
        )}
      </svg>
    </div>
  );
}
