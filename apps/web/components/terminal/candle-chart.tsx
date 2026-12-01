"use client";

import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type AutoscaleInfo,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { useEffect, useRef, useState } from "react";

import type { Candle } from "@/lib/candles";

import { useTheme } from "../providers";
import { cn, focusRing } from "../ui/cn";

export type LineKind = "stop" | "takeProfit" | "entry" | "protect" | "boost";

export interface ChartLine {
  id: string;
  price: number;
  kind: LineKind;
  title: string;
  /** Dragging the line on the chart calls this with the new price. */
  onDrag?: (price: number) => void;
}

export interface ChartBand {
  low: number;
  high: number;
  tone: "protect" | "boost" | "start";
  label: string;
  active?: boolean;
}

export interface ChartMarker {
  time: number;
  tone: "protect" | "boost" | "floor" | "neutral";
  text: string;
  above?: boolean;
}

/** Resolve a CSS colour (oklch tokens included) to rgba for the canvas. */
function resolveColor(cssVar: string, alpha = 1): string {
  if (typeof document === "undefined") return "rgba(128,128,128,1)";
  const value = getComputedStyle(document.documentElement).getPropertyValue(cssVar).trim();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d");
  if (!ctx || !value) return "rgba(128,128,128,1)";
  ctx.fillStyle = value;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgba(${r},${g},${b},${((a ?? 255) / 255) * alpha})`;
}

function palette() {
  return {
    text: resolveColor("--muted-foreground"),
    grid: resolveColor("--chart-grid"),
    border: resolveColor("--border"),
    up: resolveColor("--long"),
    down: resolveColor("--short"),
    floor: resolveColor("--floor"),
    protect: resolveColor("--protect"),
    boost: resolveColor("--boost"),
    neutral: resolveColor("--muted-foreground"),
  };
}

export function CandleChart({
  candles,
  lines = [],
  bands = [],
  markers = [],
  precision,
  timeframes,
  timeframe,
  onTimeframe,
  className,
  label,
}: {
  candles: Candle[];
  lines?: ChartLine[];
  bands?: ChartBand[];
  markers?: ChartMarker[];
  precision: number;
  timeframes?: readonly { label: string; seconds: number }[];
  timeframe?: number;
  onTimeframe?: (seconds: number) => void;
  className?: string;
  label: string;
}) {
  const { theme } = useTheme();
  const container = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const markerApi = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const priceLines = useRef(new Map<string, IPriceLine>());
  const linesRef = useRef(lines);
  const bandsRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [hoverLine, setHoverLine] = useState(false);
  // Keep the stop, take-profit and checkpoints in view (on by default).
  const [fitLines, setFitLines] = useState(true);
  const fitted = useRef(false);

  useEffect(() => {
    linesRef.current = lines;
  }, [lines]);

  // Create the chart once; restyle on theme changes.
  useEffect(() => {
    if (!container.current) return;
    const colors = palette();
    const instance = createChart(container.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "rgba(0,0,0,0)" },
        textColor: colors.text,
        fontFamily: "var(--font-geist-mono), ui-monospace, monospace",
        fontSize: 11,
        attributionLogo: false,
      },
      grid: { vertLines: { color: colors.grid }, horzLines: { color: colors.grid } },
      rightPriceScale: { borderColor: colors.border, scaleMargins: { top: 0.12, bottom: 0.12 } },
      timeScale: {
        borderColor: colors.border,
        timeVisible: true,
        secondsVisible: true,
        rightOffset: 6,
      },
      crosshair: { mode: CrosshairMode.Normal },
    });
    const candleSeries = instance.addSeries(CandlestickSeries, {
      upColor: colors.up,
      downColor: colors.down,
      wickUpColor: colors.up,
      wickDownColor: colors.down,
      borderVisible: false,
      priceLineVisible: true,
    });
    chart.current = instance;
    series.current = candleSeries;
    markerApi.current = createSeriesMarkers(candleSeries, []);
    const lineMap = priceLines.current;
    return () => {
      instance.remove();
      chart.current = null;
      series.current = null;
      markerApi.current = null;
      lineMap.clear();
      fitted.current = false;
    };
  }, []);

  useEffect(() => {
    const colors = palette();
    chart.current?.applyOptions({
      layout: { textColor: colors.text },
      grid: { vertLines: { color: colors.grid }, horzLines: { color: colors.grid } },
      rightPriceScale: { borderColor: colors.border },
      timeScale: { borderColor: colors.border },
    });
    series.current?.applyOptions({
      upColor: colors.up,
      downColor: colors.down,
      wickUpColor: colors.up,
      wickDownColor: colors.down,
    });
    // Price lines carry colours too: rebuild them.
    for (const [id, line] of priceLines.current) {
      series.current?.removePriceLine(line);
      priceLines.current.delete(id);
    }
  }, [theme]);

  useEffect(() => {
    series.current?.applyOptions({
      autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
        const base = original();
        if (!fitLines || !base?.priceRange || linesRef.current.length === 0) return base;
        const prices = linesRef.current.map((l) => l.price).filter((p) => p > 0);
        return {
          ...base,
          priceRange: {
            minValue: Math.min(base.priceRange.minValue, ...prices),
            maxValue: Math.max(base.priceRange.maxValue, ...prices),
          },
        };
      },
    });
    chart.current?.priceScale("right").applyOptions({ autoScale: true });
  }, [fitLines, lines]);

  useEffect(() => {
    series.current?.applyOptions({
      priceFormat: { type: "price", precision, minMove: 1 / 10 ** precision },
    });
  }, [precision]);

  useEffect(() => {
    if (!series.current) return;
    series.current.setData(candles.map((c) => ({ ...c, time: c.time as UTCTimestamp })));
    if (!fitted.current && candles.length > 1) {
      chart.current?.timeScale().fitContent();
      fitted.current = true;
    }
  }, [candles]);

  // Price lines: add, move or remove to match `lines`.
  useEffect(() => {
    const s = series.current;
    if (!s) return;
    const colors = palette();
    const color = (kind: LineKind) =>
      kind === "stop" || kind === "takeProfit"
        ? colors.floor
        : kind === "protect"
          ? colors.protect
          : kind === "boost"
            ? colors.boost
            : colors.neutral;
    const wanted = new Set(lines.map((l) => l.id));
    for (const [id, line] of priceLines.current) {
      if (!wanted.has(id)) {
        s.removePriceLine(line);
        priceLines.current.delete(id);
      }
    }
    for (const line of lines) {
      const options = {
        price: line.price,
        color: color(line.kind),
        lineWidth: (line.kind === "stop" || line.kind === "takeProfit" ? 2 : 1) as 1 | 2,
        lineStyle:
          line.kind === "entry"
            ? LineStyle.Dotted
            : line.kind === "takeProfit" || line.kind === "protect" || line.kind === "boost"
              ? LineStyle.Dashed
              : LineStyle.Solid,
        axisLabelVisible: true,
        title: line.title,
      };
      const existing = priceLines.current.get(line.id);
      if (existing) existing.applyOptions(options);
      else priceLines.current.set(line.id, s.createPriceLine(options));
    }
  }, [lines, theme]);

  useEffect(() => {
    if (!markerApi.current) return;
    const colors = palette();
    const tone = {
      protect: colors.protect,
      boost: colors.boost,
      floor: colors.floor,
      neutral: colors.neutral,
    };
    const known = new Set(candles.map((c) => c.time));
    const step = candles.length > 1 ? candles[1]!.time - candles[0]!.time : 60;
    const list: SeriesMarker<Time>[] = markers
      .map((m) => {
        // Snap to the candle that contains the step.
        const bucket = Math.floor(m.time / step) * step;
        return known.has(bucket)
          ? {
              time: bucket as UTCTimestamp,
              position: m.above ? ("aboveBar" as const) : ("belowBar" as const),
              color: tone[m.tone],
              shape: m.above ? ("arrowDown" as const) : ("arrowUp" as const),
              text: m.text,
            }
          : null;
      })
      .filter((m): m is NonNullable<typeof m> => m !== null)
      .sort((a, b) => (a.time as number) - (b.time as number));
    markerApi.current.setMarkers(list);
  }, [markers, candles, theme]);

  // Zone bands follow the price scale on every frame.
  useEffect(() => {
    let frame = 0;
    const draw = () => {
      const host = bandsRef.current;
      const s = series.current;
      if (host && s) {
        const children = host.children;
        bands.forEach((band, i) => {
          const el = children[i] as HTMLDivElement | undefined;
          if (!el) return;
          const top = band.high === Infinity ? 0 : s.priceToCoordinate(band.high);
          const bottom = band.low <= 0 ? host.clientHeight : s.priceToCoordinate(band.low);
          if (top === null || bottom === null) {
            el.style.display = "none";
            return;
          }
          const y0 = Math.max(0, Math.min(top, bottom));
          const y1 = Math.min(host.clientHeight, Math.max(top, bottom));
          el.style.display = y1 - y0 > 1 ? "block" : "none";
          el.style.transform = `translateY(${y0}px)`;
          el.style.height = `${y1 - y0}px`;
        });
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [bands]);

  // Dragging the stop or take-profit straight on the chart.
  const nearLine = (y: number): ChartLine | null => {
    const s = series.current;
    if (!s) return null;
    for (const line of linesRef.current) {
      if (!line.onDrag) continue;
      const ly = s.priceToCoordinate(line.price);
      if (ly !== null && Math.abs(ly - y) <= 6) return line;
    }
    return null;
  };
  const localY = (clientY: number) =>
    clientY - (container.current?.getBoundingClientRect().top ?? 0);

  return (
    <div className={cn("relative flex min-h-0 flex-col", className)}>
      {timeframes && onTimeframe && (
        <div
          className="flex h-8 shrink-0 items-center gap-0.5 border-b border-border px-2"
          role="toolbar"
          aria-label="Candle size"
        >
          {timeframes.map((tf) => (
            <button
              key={tf.seconds}
              type="button"
              aria-pressed={timeframe === tf.seconds}
              onClick={() => onTimeframe(tf.seconds)}
              className={cn(
                "h-6 rounded px-2 font-mono text-[11px] transition-colors duration-150",
                focusRing,
                timeframe === tf.seconds
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {tf.label}
            </button>
          ))}
          <span className="ml-auto hidden text-[11px] text-muted-foreground md:inline">
            {lines.some((l) => l.onDrag) ? "Drag the stop or take-profit line to move it" : ""}
          </span>
          {lines.length > 0 && (
            <button
              type="button"
              aria-pressed={fitLines}
              onClick={() => setFitLines((f) => !f)}
              title="Fit the price scale to your stop, take-profit and leverage zones"
              className={cn(
                "ml-auto h-6 rounded px-2 text-[11px] transition-colors duration-150 md:ml-2",
                focusRing,
                fitLines
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Show zones
            </button>
          )}
        </div>
      )}
      <div
        className="relative min-h-0 flex-1"
        role="img"
        aria-label={label}
        style={{ cursor: dragging || hoverLine ? "ns-resize" : undefined }}
        onPointerDownCapture={(e) => {
          const line = nearLine(localY(e.clientY));
          if (!line) return;
          e.preventDefault();
          e.stopPropagation();
          (e.target as Element).setPointerCapture?.(e.pointerId);
          chart.current?.applyOptions({ handleScroll: false, handleScale: false });
          setDragging(line.id);
        }}
        onPointerMoveCapture={(e) => {
          const y = localY(e.clientY);
          if (!dragging) {
            setHoverLine(nearLine(y) !== null);
            return;
          }
          const price = series.current?.coordinateToPrice(y);
          const line = linesRef.current.find((l) => l.id === dragging);
          if (price != null && price > 0 && line?.onDrag) line.onDrag(price);
        }}
        onPointerUpCapture={() => {
          if (!dragging) return;
          setDragging(null);
          chart.current?.applyOptions({ handleScroll: true, handleScale: true });
        }}
      >
        <div
          ref={bandsRef}
          aria-hidden
          className="pointer-events-none absolute inset-0 z-0 overflow-hidden"
        >
          {bands.map((band, i) => (
            <div
              key={i}
              className={cn(
                "absolute inset-x-0 top-0 border-y",
                band.tone === "protect" && "border-protect/20 bg-protect-soft",
                band.tone === "boost" && "border-boost/20 bg-boost-soft",
                band.tone === "start" && "border-transparent",
                band.active && "border-y-2 border-dashed",
              )}
              style={{ display: "none", opacity: band.active ? 1 : 0.55 }}
            >
              <span
                className={cn(
                  "absolute left-2 top-1 font-mono text-[10px]",
                  band.active ? "font-semibold text-foreground" : "text-muted-foreground",
                )}
              >
                {band.label}
              </span>
            </div>
          ))}
        </div>
        <div ref={container} className="absolute inset-0 z-[1]" />
      </div>
    </div>
  );
}
