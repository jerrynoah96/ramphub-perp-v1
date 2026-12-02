"use client";

import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  PriceScaleMode,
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

import { formatPercent } from "@/lib/format";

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

function withAlpha(rgba: string, alpha: number): string {
  return rgba.replace(/,\s*[\d.]+\)$/, `,${alpha})`);
}

function ToolButton({
  pressed,
  onClick,
  title,
  children,
}: {
  pressed?: boolean;
  onClick: () => void;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      title={title}
      className={cn(
        "h-6 rounded px-2 text-[11px] transition-colors duration-150",
        focusRing,
        pressed ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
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
  fitZones = false,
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
  /** Start with the price scale stretched over every line and zone. */
  fitZones?: boolean;
}) {
  const { theme } = useTheme();
  const container = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volume = useRef<ISeriesApi<"Histogram"> | null>(null);
  const markerApi = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const priceLines = useRef(new Map<string, IPriceLine>());
  const linesRef = useRef(lines);
  const bandsRef = useRef<HTMLDivElement>(null);
  // Leverage levels are labelled inside the pane, by the price scale, so their
  // labels never sit on top of the scale's own numbers.
  const levelsRef = useRef<HTMLDivElement>(null);
  const levels = lines.filter((l) => l.kind === "protect" || l.kind === "boost");
  const [dragging, setDragging] = useState<string | null>(null);
  const [hoverLine, setHoverLine] = useState(false);
  // Stretch the price scale to keep the stop, take-profit and zones in view.
  const [fitLines, setFitLines] = useState(fitZones);
  const [log, setLog] = useState(false);
  // The candle under the crosshair (null: the latest one).
  const [hover, setHover] = useState<Candle | null>(null);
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
        secondsVisible: false,
        rightOffset: 8,
        barSpacing: 8,
      },
      crosshair: { mode: CrosshairMode.Normal },
    });
    const volumeSeries = instance.addSeries(HistogramSeries, {
      priceScaleId: "volume",
      priceFormat: { type: "volume" },
      lastValueVisible: false,
      priceLineVisible: false,
    });
    instance.priceScale("volume").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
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
    volume.current = volumeSeries;
    instance.subscribeCrosshairMove((param) => {
      const bar = param.seriesData.get(candleSeries) as
        { time: number; open: number; high: number; low: number; close: number } | undefined;
      setHover(bar && "open" in bar ? { ...bar, time: Number(bar.time) } : null);
    });
    markerApi.current = createSeriesMarkers(candleSeries, []);
    const lineMap = priceLines.current;
    return () => {
      instance.remove();
      chart.current = null;
      series.current = null;
      volume.current = null;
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
  }, [fitLines]);

  useEffect(() => {
    chart.current?.priceScale("right").applyOptions({
      mode: log ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
    });
  }, [log]);

  // A new candle size starts zoomed on the latest candles again.
  useEffect(() => {
    fitted.current = false;
  }, [timeframe]);

  useEffect(() => {
    series.current?.applyOptions({
      priceFormat: { type: "price", precision, minMove: 1 / 10 ** precision },
    });
  }, [precision]);

  useEffect(() => {
    if (!series.current) return;
    series.current.setData(
      candles.map((c) => ({
        time: c.time as UTCTimestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      })),
    );
    const colors = palette();
    const upVolume = withAlpha(colors.up, 0.35);
    const downVolume = withAlpha(colors.down, 0.35);
    volume.current?.setData(
      candles
        .filter((c) => c.volume !== undefined)
        .map((c) => ({
          time: c.time as UTCTimestamp,
          value: c.volume!,
          color: c.close >= c.open ? upVolume : downVolume,
        })),
    );
    if (!fitted.current && candles.length > 1) {
      showLatest();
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
        // Stop, take-profit and entry keep their price on the scale; levels
        // are labelled in the pane instead (see `levelsRef`).
        axisLabelVisible: line.kind !== "protect" && line.kind !== "boost",
        title: line.kind === "protect" || line.kind === "boost" ? "" : line.title,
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
      const labels = levelsRef.current;
      if (labels && s) {
        const scale = chart.current?.priceScale("right").width() ?? 0;
        levels.forEach((line, i) => {
          const el = labels.children[i] as HTMLSpanElement | undefined;
          if (!el) return;
          const y = s.priceToCoordinate(line.price);
          if (y === null || y < 0 || y > labels.clientHeight) {
            el.style.display = "none";
            return;
          }
          el.style.display = "block";
          el.style.right = `${scale + 4}px`;
          el.style.transform = `translateY(${y - 9}px)`;
        });
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [bands, levels]);

  // Candles about 8 px apart, the latest at the right edge.
  function showLatest() {
    const count = series.current?.data().length ?? 0;
    if (count === 0) return;
    const bars = Math.max(30, Math.floor((container.current?.clientWidth ?? 960) / 8));
    chart.current?.timeScale().setVisibleLogicalRange({ from: count - bars, to: count + 6 });
    chart.current?.priceScale("right").applyOptions({ autoScale: true });
  }

  const shown = hover ?? candles.at(-1) ?? null;
  const shownVolume = shown ? candles.find((c) => c.time === shown.time)?.volume : undefined;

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
          <span className="ml-auto" />
          {lines.length > 0 && (
            <ToolButton
              pressed={fitLines}
              onClick={() => setFitLines((f) => !f)}
              title="Stretch the price scale to show your stop, take-profit and every leverage zone"
            >
              Fit zones
            </ToolButton>
          )}
          <ToolButton
            pressed={log}
            onClick={() => setLog((l) => !l)}
            title="Logarithmic price scale"
          >
            log
          </ToolButton>
          <ToolButton onClick={showLatest} title="Back to the latest candles, price scale on auto">
            auto
          </ToolButton>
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
        {shown && (
          <div
            aria-hidden
            className="pointer-events-none absolute left-2 top-1.5 z-[2] flex flex-wrap gap-x-2 font-mono text-[11px] tabular-nums"
          >
            {(["open", "high", "low", "close"] as const).map((k) => (
              <span key={k} className="text-muted-foreground">
                {k[0]!.toUpperCase()}
                <span className={shown.close >= shown.open ? "text-long" : "text-short"}>
                  {shown[k].toFixed(precision)}
                </span>
              </span>
            ))}
            <span className={shown.close >= shown.open ? "text-long" : "text-short"}>
              {(shown.close - shown.open >= 0 ? "+" : "") +
                (shown.close - shown.open).toFixed(precision)}{" "}
              ({formatPercent(((shown.close - shown.open) / shown.open) * 100, { sign: "always" })})
            </span>
            {shownVolume !== undefined && (
              <span className="text-muted-foreground">
                Vol{" "}
                <span className="text-foreground">
                  {Intl.NumberFormat("en-US", {
                    notation: "compact",
                    maximumFractionDigits: 2,
                  }).format(shownVolume)}
                </span>
              </span>
            )}
          </div>
        )}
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
                  "absolute bottom-0.5 left-2 font-mono text-[10px]",
                  band.active ? "font-semibold text-foreground" : "text-muted-foreground",
                )}
              >
                {/* Only the zone the price is in; levels are labelled at the right. */}
                {band.active && band.tone !== "start" ? band.label : null}
              </span>
            </div>
          ))}
        </div>
        <div
          ref={levelsRef}
          aria-hidden
          className="pointer-events-none absolute inset-0 z-[2] overflow-hidden"
        >
          {levels.map((line) => (
            <span
              key={line.id}
              className={cn(
                "absolute top-0 rounded px-1 font-mono text-[10px] leading-[18px] tabular-nums",
                line.kind === "protect" ? "bg-protect text-background" : "bg-boost text-background",
              )}
              style={{ display: "none" }}
            >
              {line.title} · {line.price.toFixed(precision)}
            </span>
          ))}
        </div>
        <div ref={container} className="absolute inset-0 z-[1]" />
      </div>
    </div>
  );
}
