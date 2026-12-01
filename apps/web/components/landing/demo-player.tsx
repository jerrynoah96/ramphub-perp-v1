"use client";

import { Pause, Play, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";

import { DEMO_SCENARIOS, playDemo, type DemoFrame, type DemoScenario } from "@/lib/demo";
import { formatUsd } from "@/lib/format";

import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { Segmented } from "../ui/segmented";

const W = 480;
const H = 180;
const PAD = { left: 8, right: 8, top: 10, bottom: 10 };

function EquityChart({ frames, index }: { frames: DemoFrame[]; index: number }) {
  const max = Math.max(...frames.flatMap((f) => [f.protectedEquity, f.normalEquity])) * 1.08;
  const x = (i: number) => PAD.left + (i / (frames.length - 1)) * (W - PAD.left - PAD.right);
  const y = (v: number) => PAD.top + (1 - v / max) * (H - PAD.top - PAD.bottom);
  const line = (pick: (f: DemoFrame) => number) =>
    frames
      .slice(0, index + 1)
      .map((f, i) => `${x(i)},${y(pick(f))}`)
      .join(" ");
  const current = frames[index]!;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-44 w-full" preserveAspectRatio="none" aria-hidden>
      <line
        x1={PAD.left}
        x2={W - PAD.right}
        y1={y(100)}
        y2={y(100)}
        className="stroke-border"
        strokeDasharray="3 3"
      />
      <polyline
        points={line((f) => f.normalEquity)}
        fill="none"
        className="stroke-muted-foreground"
        strokeWidth={2}
        strokeDasharray="5 4"
        vectorEffect="non-scaling-stroke"
      />
      <polyline
        points={line((f) => f.protectedEquity)}
        fill="none"
        className="stroke-foreground"
        strokeWidth={2.5}
        vectorEffect="non-scaling-stroke"
      />
      <circle cx={x(index)} cy={y(current.protectedEquity)} r={4} className="fill-foreground" />
    </svg>
  );
}

function Account({
  title,
  frame,
  which,
  highlight,
}: {
  title: string;
  frame: DemoFrame;
  which: "normal" | "protected";
  highlight?: boolean;
}) {
  const equity = which === "normal" ? frame.normalEquity : frame.protectedEquity;
  const leverage = which === "normal" ? frame.normalLeverage : frame.protectedLeverage;
  const wiped = which === "normal" && equity <= 0;
  return (
    <div
      className={cn(
        "flex flex-1 flex-col gap-2 rounded-lg border p-4",
        highlight ? "border-foreground/20 bg-card" : "border-border bg-muted/40",
      )}
    >
      <span className="text-xs font-medium text-muted-foreground">{title}</span>
      <span className="font-mono text-2xl font-semibold tabular-nums">{formatUsd(equity)}</span>
      <span className="font-mono text-xs tabular-nums text-muted-foreground">
        {wiped
          ? "liquidated"
          : `${Number.isFinite(leverage) ? leverage.toFixed(leverage < 10 ? 1 : 0) : "--"}x leverage`}
      </span>
    </div>
  );
}

/** Plays the fixture scenarios: a normal 10x perp next to the curve. */
export function DemoPlayer() {
  const [scenarioId, setScenarioId] = useState<DemoScenario["id"]>("fall");
  const scenario = DEMO_SCENARIOS.find((s) => s.id === scenarioId)!;
  const frames = playDemo(scenario);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const last = frames.length - 1;

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      setIndex((i) => {
        if (i >= last) {
          setPlaying(false);
          return i;
        }
        return i + 1;
      });
    }, 650);
    return () => clearInterval(timer);
  }, [playing, last]);

  const frame = frames[index]!;
  const done = index === last;
  const outcome =
    frame.outcome === "stop"
      ? "Stop hit"
      : frame.outcome === "takeProfit"
        ? "Take-profit hit"
        : null;

  return (
    <div className="flex flex-col gap-4">
      <Segmented
        label="Scenario"
        value={scenarioId}
        onChange={(id) => {
          setScenarioId(id);
          setIndex(0);
          setPlaying(true);
        }}
        options={DEMO_SCENARIOS.map((s) => ({ value: s.id, label: s.label }))}
      />
      <p className="text-sm text-muted-foreground">{scenario.summary}</p>
      <div className="flex items-center gap-3">
        <Button
          variant="outline"
          size="icon"
          aria-label={playing ? "Pause" : done ? "Play again" : "Play"}
          onClick={() => {
            if (playing) setPlaying(false);
            else {
              if (done) setIndex(0);
              setPlaying(true);
            }
          }}
        >
          {playing ? (
            <Pause className="h-4 w-4" aria-hidden />
          ) : done ? (
            <RotateCcw className="h-4 w-4" aria-hidden />
          ) : (
            <Play className="h-4 w-4" aria-hidden />
          )}
        </Button>
        <label className="flex flex-1 items-center gap-3">
          <span className="sr-only">Step through the price path</span>
          <input
            type="range"
            min={0}
            max={last}
            value={index}
            onChange={(e) => {
              setPlaying(false);
              setIndex(Number(e.target.value));
            }}
            className="w-full accent-foreground"
          />
        </label>
        <span className="whitespace-nowrap text-right font-mono text-sm font-semibold tabular-nums">
          SOL {formatUsd(frame.price)}
        </span>
      </div>
      <div className="flex flex-col gap-1">
        <EquityChart frames={frames} index={index} />
        <div className="flex gap-4 text-xs text-muted-foreground" aria-hidden>
          <span className="flex items-center gap-1.5">
            <span className="h-0.5 w-4 bg-foreground" />
            Ramphub Perp
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-4 border-t-2 border-dashed border-muted-foreground" />
            Normal perp
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-4 border-t border-dashed border-border" />
            $100 put in
          </span>
        </div>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row" aria-live="polite">
        <Account title="A normal 10x perp" frame={frame} which="normal" />
        <Account title="Ramphub Perp, same $100" frame={frame} which="protected" highlight />
      </div>
      <p className="min-h-5 text-sm font-medium">
        {outcome &&
          `${outcome}: you leave with ${formatUsd(frame.protectedEquity)}; the normal perp ${frame.normalEquity <= 0 ? "was wiped out" : `has ${formatUsd(frame.normalEquity)}`}.`}
        {!outcome &&
          done &&
          `Back at ${formatUsd(frame.price)}: ${formatUsd(frame.protectedEquity)} with Ramphub Perp, ${formatUsd(frame.normalEquity)} with a normal perp.`}
      </p>
    </div>
  );
}
