"use client";

import {
  liquidationPrice,
  newCurve,
  zones,
  type CurveParams,
  type MarketRisk,
  type Zone,
  type ZoneViolation,
} from "@ramphub-perp/curve-math";
import { useMemo, useRef, useState } from "react";

import { formatLeverage } from "@/lib/format";
import { formatTicks, ticksToUsd, usdToTicks, type Market } from "@/lib/market";

import { cn } from "../ui/cn";
import { useElementWidth } from "./use-element-width";

type Units = Pick<Market, "symbol" | "tickSize" | "baseLotDecimals">;

export type ZoneKey = "start" | `down-${number}` | `up-${number}`;

export function zoneKey(zone: Pick<Zone, "kind">): ZoneKey {
  return zone.kind.kind === "start" ? "start" : `${zone.kind.kind}-${zone.kind.level}`;
}

const TONE = {
  down: { fill: "var(--protect-soft)", line: "var(--protect)" },
  start: { fill: "var(--muted)", line: "var(--chart-line)" },
  up: { fill: "var(--boost-soft)", line: "var(--boost)" },
} as const;

export interface CurveChartProps {
  params: CurveParams;
  market: Units;
  risk: MarketRisk;
  /** Live mark price, drawn as a marker on the curve. */
  markPrice?: bigint | null;
  /** The what-if price. */
  probePrice?: bigint | null;
  /** Effective multiplier now (shows a pullback cap below the curve). */
  effectiveMultiplier?: number | null;
  violations?: ZoneViolation[];
  /** Small, static, no labels: the preset thumbnails. */
  compact?: boolean;
  height?: number;
  /** Drag checkpoints and select zones. */
  onMoveCheckpoint?: (index: number, price: bigint) => void;
  selectedZone?: ZoneKey | null;
  onSelectZone?: (key: ZoneKey) => void;
  className?: string;
  label?: string;
}

interface Geometry {
  minUsd: number;
  maxUsd: number;
  maxLev: number;
}

export function CurveChart(props: CurveChartProps) {
  const {
    params,
    market,
    risk,
    compact = false,
    height = compact ? 72 : 260,
    violations = [],
    selectedZone,
    onSelectZone,
    onMoveCheckpoint,
  } = props;
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const svgRef = useRef<SVGSVGElement>(null);
  const [dragging, setDragging] = useState<number | null>(null);

  const curve = useMemo(() => newCurve(params), [params]);
  const usd = (ticks: bigint) => ticksToUsd(ticks, market);

  const geometry = useMemo((): Geometry | null => {
    if (!curve.ok) return null;
    const prices = [
      params.entryPrice,
      params.stopPrice,
      ...params.checkpoints.map((c) => c.price),
      ...(params.takeProfitPrice ? [params.takeProfitPrice] : []),
      ...(props.markPrice ? [props.markPrice] : []),
      ...(props.probePrice ? [props.probePrice] : []),
    ].map((p) => ticksToUsd(p, market));
    let min = Math.min(...prices);
    let max = Math.max(...prices);
    // Without a take-profit, show as much room above entry as below it.
    if (!params.takeProfitPrice) {
      const entry = ticksToUsd(params.entryPrice, market);
      const span = Math.abs(entry - ticksToUsd(params.stopPrice, market));
      if (params.side === "long") max = Math.max(max, entry + span * 1.6);
      else min = Math.min(min, entry - span * 1.6);
    }
    const pad = (max - min) * 0.06 || max * 0.02;
    const levels = [params.startMultiplier, ...params.checkpoints.map((c) => c.multiplier)];
    return { minUsd: min - pad, maxUsd: max + pad, maxLev: Math.max(...levels) * 1.18 };
  }, [curve.ok, params, market, props.markPrice, props.probePrice]);

  const left = compact ? 2 : 44;
  const right = compact ? 2 : 12;
  const top = compact ? 4 : 20;
  const bottom = compact ? 4 : 30;
  const plotW = Math.max(1, width - left - right);
  const plotH = height - top - bottom;

  if (!curve.ok || !geometry || width === 0) {
    return <div ref={ref} className={cn("w-full", props.className)} style={{ height }} />;
  }

  const x = (priceUsd: number) =>
    left + ((priceUsd - geometry.minUsd) / (geometry.maxUsd - geometry.minUsd)) * plotW;
  const y = (multiplier: number) => top + plotH - (multiplier / geometry.maxLev) * plotH;
  const clampX = (v: number) => Math.min(Math.max(v, left), left + plotW);

  const curveZones = zones(curve.value);
  const unsafe = new Set(violations.map((v) => zoneKey({ kind: v.zoneKind })));

  // Step line through the zones, left to right.
  const ordered = [...curveZones].sort((a, b) => (a.low < b.low ? -1 : 1));
  const zoneX = (zone: Zone) => {
    const lo = zone.low === 0n ? geometry.minUsd : usd(zone.low);
    const hi = zone.high > BigInt(Number.MAX_SAFE_INTEGER) ? geometry.maxUsd : usd(zone.high);
    return [clampX(x(lo)), clampX(x(hi))] as const;
  };
  let path = "";
  ordered.forEach((zone, i) => {
    const [x0, x1] = zoneX(zone);
    const yy = y(zone.multiplier);
    path += i === 0 ? `M${x0},${yy}` : `L${x0},${yy}`;
    path += `L${x1},${yy}`;
  });

  const ticks = leverageTicks(geometry.maxLev);
  const stopX = x(usd(params.stopPrice));
  const tpX = params.takeProfitPrice ? x(usd(params.takeProfitPrice)) : null;
  const entryX = x(usd(params.entryPrice));

  const priceFromClientX = (clientX: number) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const px = clientX - rect.left;
    const priceUsd = geometry.minUsd + ((px - left) / plotW) * (geometry.maxUsd - geometry.minUsd);
    return usdToTicks(priceUsd, market);
  };

  const step = (price: bigint, direction: number, big: boolean) => {
    const unit = (price * BigInt(big ? 100 : 10)) / 10_000n || 1n;
    return price + unit * BigInt(direction);
  };

  const description =
    props.label ??
    `Leverage curve: ${formatLeverage(params.startMultiplier)} from entry, ${params.checkpoints.length} levels, stop at ${formatTicks(params.stopPrice, market)}.`;

  return (
    <div ref={ref} className={cn("relative w-full select-none", props.className)}>
      <svg
        ref={svgRef}
        width={width}
        height={height}
        role={onMoveCheckpoint ? "group" : "img"}
        aria-label={description}
        className="block touch-none"
        onPointerMove={(e) => {
          if (dragging === null || !onMoveCheckpoint) return;
          const price = priceFromClientX(e.clientX);
          if (price !== null && price > 0n) onMoveCheckpoint(dragging, price);
        }}
        onPointerUp={() => setDragging(null)}
        onPointerLeave={() => setDragging(null)}
      >
        {!compact &&
          ticks.map((t) => (
            <g key={t}>
              <line x1={left} x2={left + plotW} y1={y(t)} y2={y(t)} stroke="var(--chart-grid)" />
              <text
                x={left - 8}
                y={y(t)}
                dy="0.32em"
                textAnchor="end"
                className="fill-muted-foreground font-mono text-[10px]"
              >
                {formatLeverage(t)}
              </text>
            </g>
          ))}

        {curveZones.map((zone) => {
          const key = zoneKey(zone);
          const [x0, x1] = zoneX(zone);
          const tone = TONE[zone.kind.kind];
          const isUnsafe = unsafe.has(key);
          const selected = selectedZone === key;
          const rectProps = {
            x: x0,
            y: y(zone.multiplier),
            width: Math.max(0, x1 - x0),
            height: Math.max(0, top + plotH - y(zone.multiplier)),
          };
          return (
            <g key={key}>
              <rect
                {...rectProps}
                fill={
                  isUnsafe ? "color-mix(in oklch, var(--destructive) 18%, transparent)" : tone.fill
                }
                stroke={selected ? tone.line : isUnsafe ? "var(--destructive)" : "none"}
                strokeWidth={selected || isUnsafe ? 1.5 : 0}
                strokeDasharray={isUnsafe && !selected ? "4 3" : undefined}
              />
              {onSelectZone && (
                <rect
                  {...rectProps}
                  y={top}
                  height={plotH}
                  fill="transparent"
                  className="cursor-pointer"
                  onClick={() => onSelectZone(key)}
                >
                  <title>{`${formatLeverage(zone.multiplier)} zone`}</title>
                </rect>
              )}
              {!compact && x1 - x0 > 34 && (
                <text
                  x={(x0 + x1) / 2}
                  y={y(zone.multiplier) - 6}
                  textAnchor="middle"
                  className="pointer-events-none fill-foreground font-mono text-[11px] font-medium"
                >
                  {formatLeverage(zone.multiplier)}
                </text>
              )}
              {!compact && zone.sizingPrice !== null && (
                <LiquidationMark
                  x={x(
                    usd(
                      liquidationPrice(
                        params.side,
                        zone.sizingPrice,
                        zone.multiplier,
                        params.bandBps,
                        risk,
                      ),
                    ),
                  )}
                  left={left}
                  right={left + plotW}
                  y={top + plotH}
                  danger={isUnsafe}
                />
              )}
            </g>
          );
        })}

        <path
          d={path}
          fill="none"
          stroke="var(--chart-line)"
          strokeWidth={compact ? 1.5 : 2}
          strokeLinejoin="round"
        />

        {props.effectiveMultiplier != null &&
          props.markPrice != null &&
          props.effectiveMultiplier < Infinity && (
            <line
              x1={left}
              x2={left + plotW}
              y1={y(props.effectiveMultiplier)}
              y2={y(props.effectiveMultiplier)}
              stroke="var(--protect)"
              strokeDasharray="2 4"
              opacity={0.6}
            />
          )}

        {/* Entry, stop and take-profit */}
        {!compact && (
          <g>
            <line
              x1={entryX}
              x2={entryX}
              y1={top}
              y2={top + plotH}
              stroke="var(--muted-foreground)"
              strokeDasharray="3 3"
            />
            <text
              x={entryX}
              y={top - 6}
              textAnchor="middle"
              className="fill-muted-foreground text-[10px]"
            >
              Entry
            </text>
          </g>
        )}
        <line
          x1={stopX}
          x2={stopX}
          y1={top}
          y2={top + plotH}
          stroke="var(--floor)"
          strokeWidth={2}
        />
        {!compact && (
          <text
            x={stopX}
            y={top - 6}
            textAnchor="middle"
            className="fill-floor text-[10px] font-medium"
          >
            Stop
          </text>
        )}
        {tpX !== null && (
          <>
            <line
              x1={tpX}
              x2={tpX}
              y1={top}
              y2={top + plotH}
              stroke="var(--floor)"
              strokeWidth={2}
              strokeDasharray="5 3"
            />
            {!compact && (
              <text
                x={tpX}
                y={top - 6}
                textAnchor="middle"
                className="fill-floor text-[10px] font-medium"
              >
                Take-profit
              </text>
            )}
          </>
        )}

        {/* Price markers */}
        {props.markPrice != null && (
          <PriceMarker
            x={clampX(x(usd(props.markPrice)))}
            top={top}
            bottom={top + plotH}
            label={compact ? null : "Now"}
            color="var(--foreground)"
          />
        )}
        {props.probePrice != null && (
          <PriceMarker
            x={clampX(x(usd(props.probePrice)))}
            top={top}
            bottom={top + plotH}
            label={compact ? null : "What if"}
            color="var(--ring)"
            dashed
          />
        )}

        {/* Price axis */}
        {!compact &&
          priceTicks(geometry.minUsd, geometry.maxUsd, plotW).map((p) => (
            <text
              key={p}
              x={x(p)}
              y={height - 10}
              textAnchor="middle"
              className="fill-muted-foreground font-mono text-[10px]"
            >
              {formatAxisPrice(p)}
            </text>
          ))}

        {/* Checkpoint handles */}
        {onMoveCheckpoint &&
          params.checkpoints.map((c, index) => {
            const cx = x(usd(c.price));
            const up = (params.side === "long") === c.price > params.entryPrice;
            const color = up ? "var(--boost)" : "var(--protect)";
            // A boost is a rise for a long and a fall for a short.
            const verb = (params.side === "long") === up ? "rises to" : "falls to";
            return (
              <g
                key={`${index}`}
                role="slider"
                tabIndex={0}
                aria-label={`Level ${index + 1}: ${formatLeverage(c.multiplier)}`}
                aria-valuemin={0}
                aria-valuemax={Number.MAX_SAFE_INTEGER}
                aria-valuenow={Number(c.price)}
                aria-valuetext={`Leverage becomes ${formatLeverage(c.multiplier)} when ${market.symbol} ${verb} ${formatTicks(c.price, market)}`}
                className="cursor-ew-resize outline-none [&:focus-visible>circle:last-child]:stroke-[var(--ring)] [&:focus-visible>circle:last-child]:stroke-[3]"
                onPointerDown={(e) => {
                  (e.target as Element).setPointerCapture?.(e.pointerId);
                  setDragging(index);
                }}
                onKeyDown={(e) => {
                  const dir =
                    e.key === "ArrowRight" || e.key === "ArrowUp"
                      ? 1
                      : e.key === "ArrowLeft" || e.key === "ArrowDown"
                        ? -1
                        : 0;
                  if (!dir) return;
                  e.preventDefault();
                  onMoveCheckpoint(index, step(c.price, dir, e.shiftKey));
                }}
              >
                <line
                  x1={cx}
                  x2={cx}
                  y1={top}
                  y2={top + plotH}
                  stroke={color}
                  strokeOpacity={0.35}
                />
                <circle cx={cx} cy={y(c.multiplier)} r={16} fill="transparent" />
                <circle
                  cx={cx}
                  cy={y(c.multiplier)}
                  r={7}
                  fill="var(--background)"
                  stroke={color}
                  strokeWidth={2.5}
                />
              </g>
            );
          })}
      </svg>
    </div>
  );
}

function LiquidationMark({
  x,
  left,
  right,
  y,
  danger,
}: {
  x: number;
  left: number;
  right: number;
  y: number;
  danger: boolean;
}) {
  if (x < left || x > right) return null;
  return (
    <g>
      <line
        x1={x}
        x2={x}
        y1={y - 8}
        y2={y}
        stroke={danger ? "var(--destructive)" : "var(--muted-foreground)"}
        strokeWidth={1.5}
      />
      <title>Liquidation price for this zone</title>
    </g>
  );
}

function PriceMarker({
  x,
  top,
  bottom,
  label,
  color,
  dashed,
}: {
  x: number;
  top: number;
  bottom: number;
  label: string | null;
  color: string;
  dashed?: boolean;
}) {
  return (
    <g pointerEvents="none">
      <line
        x1={x}
        x2={x}
        y1={top}
        y2={bottom}
        stroke={color}
        strokeWidth={1.5}
        strokeDasharray={dashed ? "4 3" : undefined}
      />
      {label && (
        <text x={x + 4} y={bottom - 6} className="text-[10px] font-medium" fill={color}>
          {label}
        </text>
      )}
    </g>
  );
}

/** Leverage gridlines: about four, on round multiples. */
export function leverageTicks(maxHundredths: number): number[] {
  const max = maxHundredths / 100;
  const raw = max / 4;
  const step = [1, 2, 2.5, 5, 10, 20, 25, 50].find((s) => s >= raw) ?? 50;
  const out: number[] = [];
  for (let v = step; v <= max; v += step) out.push(Math.round(v * 100));
  return out;
}

/** About one price label per 90 px, on round values. */
export function priceTicks(min: number, max: number, width: number): number[] {
  const count = Math.max(2, Math.floor(width / 90));
  const raw = (max - min) / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max; v += step)
    out.push(Number(v.toPrecision(10)));
  return out;
}

export function formatAxisPrice(usd: number): string {
  if (usd >= 1000) return `$${Math.round(usd).toLocaleString("en-US")}`;
  if (usd >= 10) return `$${usd.toFixed(usd % 1 === 0 ? 0 : 1)}`;
  return `$${usd.toFixed(2)}`;
}
