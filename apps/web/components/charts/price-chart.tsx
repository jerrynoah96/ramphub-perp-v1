"use client";

import { useMemo, useRef, useState } from "react";

import { formatPrice } from "@/lib/format";

import { cn } from "../ui/cn";
import { formatAxisPrice, priceTicks } from "./curve-chart";
import { useElementWidth } from "./use-element-width";

export interface PricePoint {
  /** Milliseconds since the epoch. */
  t: number;
  usd: number;
}

export type BandTone = "protect" | "boost" | "start";

export interface Band {
  /** Dollar range (open-ended ranges use 0 / Infinity). */
  low: number;
  high: number;
  tone: BandTone;
  label: string;
  active?: boolean;
}

export interface PriceLine {
  usd: number;
  kind: "stop" | "takeProfit" | "entry" | "checkpoint";
  label: string;
  /** Lets the trader drag it (pointer) or move it with arrow keys. */
  onMove?: (usd: number) => void;
}

export interface Marker {
  t: number;
  usd: number;
  tone: BandTone | "floor";
  label: string;
}

const BAND_FILL: Record<BandTone, string> = {
  protect: "var(--protect-soft)",
  boost: "var(--boost-soft)",
  start: "transparent",
};

const MARKER: Record<Marker["tone"], string> = {
  protect: "var(--protect)",
  boost: "var(--boost)",
  start: "var(--chart-line)",
  floor: "var(--floor)",
};

export function PriceChart({
  points,
  bands = [],
  lines = [],
  markers = [],
  height = 240,
  label,
  className,
}: {
  points: PricePoint[];
  bands?: Band[];
  lines?: PriceLine[];
  markers?: Marker[];
  height?: number;
  label: string;
  className?: string;
}) {
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const svgRef = useRef<SVGSVGElement>(null);
  const [dragging, setDragging] = useState<number | null>(null);

  const left = 8;
  const right = 76;
  const top = 12;
  const bottom = 24;
  const plotW = Math.max(1, width - left - right);
  const plotH = height - top - bottom;

  const domain = useMemo(() => {
    const prices = [
      ...points.map((p) => p.usd),
      ...lines.map((l) => l.usd),
      ...markers.map((m) => m.usd),
    ];
    if (prices.length === 0) return null;
    let min = Math.min(...prices);
    let max = Math.max(...prices);
    const pad = (max - min) * 0.08 || max * 0.01;
    min -= pad;
    max += pad;
    const times = [...points.map((p) => p.t), ...markers.map((m) => m.t)];
    let t0 = Math.min(...times);
    let t1 = Math.max(...times);
    // Lines without any history: the time axis only needs a width.
    if (!Number.isFinite(t0)) [t0, t1] = [0, 60_000];
    if (t1 - t0 < 60_000) t0 = t1 - 60_000;
    return { min, max, t0, t1 };
  }, [points, lines, markers]);

  if (!domain || width === 0) {
    return <div ref={ref} className={cn("w-full", className)} style={{ height }} />;
  }

  const x = (t: number) => left + ((t - domain.t0) / (domain.t1 - domain.t0)) * plotW;
  const y = (usd: number) => top + plotH - ((usd - domain.min) / (domain.max - domain.min)) * plotH;
  const clampY = (v: number) => Math.min(Math.max(v, top), top + plotH);

  const usdAt = (clientY: number) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const py = clientY - rect.top;
    return domain.min + ((top + plotH - py) / plotH) * (domain.max - domain.min);
  };

  const path = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${x(p.t).toFixed(1)},${y(p.usd).toFixed(1)}`)
    .join("");
  const last = points.at(-1);

  return (
    <div ref={ref} className={cn("relative w-full select-none", className)}>
      <svg
        ref={svgRef}
        width={width}
        height={height}
        role="group"
        aria-label={label}
        className="block touch-none"
        onPointerMove={(e) => {
          if (dragging === null) return;
          const usd = usdAt(e.clientY);
          if (usd !== null && usd > 0) lines[dragging]?.onMove?.(usd);
        }}
        onPointerUp={() => setDragging(null)}
        onPointerLeave={() => setDragging(null)}
      >
        {bands.map((band, i) => {
          const y0 = clampY(y(Math.min(band.high, domain.max)));
          const y1 = clampY(y(Math.max(band.low, domain.min)));
          if (y1 - y0 <= 0) return null;
          return (
            <g key={i}>
              <rect
                x={left}
                y={y0}
                width={plotW}
                height={y1 - y0}
                fill={BAND_FILL[band.tone]}
                opacity={band.active ? 1 : 0.55}
                stroke={band.active ? "var(--ring)" : "none"}
                strokeDasharray={band.active ? "3 3" : undefined}
              />
              {y1 - y0 > 14 && (
                <text
                  x={left + 6}
                  y={(y0 + y1) / 2}
                  dy="0.32em"
                  className={cn(
                    "font-mono text-[10px]",
                    band.active ? "fill-foreground font-semibold" : "fill-muted-foreground",
                  )}
                >
                  {band.label}
                </text>
              )}
            </g>
          );
        })}

        {priceTicks(domain.min, domain.max, plotH * 1.6).map((p) => (
          <g key={p}>
            <line
              x1={left}
              x2={left + plotW}
              y1={y(p)}
              y2={y(p)}
              stroke="var(--chart-grid)"
              strokeDasharray="2 4"
            />
            <text
              x={left + plotW + 6}
              y={y(p)}
              dy="0.32em"
              className="fill-muted-foreground font-mono text-[10px]"
            >
              {formatAxisPrice(p)}
            </text>
          </g>
        ))}

        <path
          d={path}
          fill="none"
          stroke="var(--chart-line)"
          strokeWidth={1.75}
          strokeLinejoin="round"
        />

        {markers.map((m, i) => (
          <g key={i}>
            <circle
              cx={x(m.t)}
              cy={y(m.usd)}
              r={4.5}
              fill="var(--background)"
              stroke={MARKER[m.tone]}
              strokeWidth={2}
            />
            <title>{m.label}</title>
          </g>
        ))}

        {lines.map((line, i) => {
          const yy = clampY(y(line.usd));
          const color =
            line.kind === "entry"
              ? "var(--muted-foreground)"
              : line.kind === "checkpoint"
                ? "var(--protect)"
                : "var(--floor)";
          const movable = Boolean(line.onMove);
          return (
            <g
              key={`${line.kind}-${i}`}
              {...(movable
                ? {
                    role: "slider",
                    tabIndex: 0,
                    "aria-label": line.label,
                    "aria-valuemin": 0,
                    "aria-valuemax": Number.MAX_SAFE_INTEGER,
                    "aria-valuenow": line.usd,
                    "aria-valuetext": `${line.label} ${formatPrice(line.usd)}`,
                    onPointerDown: (e: React.PointerEvent) => {
                      (e.target as Element).setPointerCapture?.(e.pointerId);
                      setDragging(i);
                    },
                    onKeyDown: (e: React.KeyboardEvent) => {
                      const dir =
                        e.key === "ArrowUp" || e.key === "ArrowRight"
                          ? 1
                          : e.key === "ArrowDown" || e.key === "ArrowLeft"
                            ? -1
                            : 0;
                      if (!dir) return;
                      e.preventDefault();
                      line.onMove?.(line.usd * (1 + dir * (e.shiftKey ? 0.01 : 0.001)));
                    },
                  }
                : {})}
              className={cn(
                movable &&
                  "cursor-ns-resize outline-none [&:focus-visible>rect]:stroke-[var(--ring)] [&:focus-visible>rect]:stroke-2",
              )}
            >
              {movable && (
                <rect x={left} y={yy - 12} width={plotW + right} height={24} fill="transparent" />
              )}
              <line
                x1={left}
                x2={left + plotW}
                y1={yy}
                y2={yy}
                stroke={color}
                strokeWidth={line.kind === "entry" ? 1 : 2}
                strokeDasharray={
                  line.kind === "takeProfit" ? "6 4" : line.kind === "entry" ? "3 3" : undefined
                }
              />
              <rect
                x={left + plotW + 2}
                y={yy - 10}
                width={right - 4}
                height={20}
                rx={4}
                fill={color}
              />
              <text
                x={left + plotW + right / 2}
                y={yy}
                dy="0.32em"
                textAnchor="middle"
                className="fill-background font-mono text-[10px] font-semibold"
              >
                {formatAxisPrice(line.usd)}
              </text>
              {movable && (
                <text
                  x={left + plotW - 6}
                  y={yy - 6}
                  textAnchor="end"
                  className="text-[10px] font-medium"
                  fill={color}
                >
                  {line.label} · drag
                </text>
              )}
            </g>
          );
        })}

        {last && (
          <g pointerEvents="none">
            <circle cx={x(last.t)} cy={y(last.usd)} r={3.5} fill="var(--foreground)" />
          </g>
        )}
      </svg>
    </div>
  );
}
