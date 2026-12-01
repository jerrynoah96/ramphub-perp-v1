import { demoLeverageProfile } from "@/lib/demo";

const W = 360;
const H = 220;
const PAD = { left: 28, right: 12, top: 14, bottom: 30 };
const MAX = 25;

const x = (price: number) => PAD.left + ((price - 90) / 20) * (W - PAD.left - PAD.right);
const y = (leverage: number) =>
  PAD.top + (1 - Math.min(leverage, MAX) / MAX) * (H - PAD.top - PAD.bottom);

/**
 * Leverage by price for a $100 long at 10x: a normal perp's climbs toward
 * liquidation as price falls; the curve steps down instead, and up as price
 * rises.
 */
export function LeverageProfile() {
  const profile = demoLeverageProfile();
  // The normal perp's line, cut where it leaves the top of the chart.
  const visible = profile.filter((p) => p.normal <= MAX);
  const first = visible[0]!;
  // Normal leverage is 10p / (10p - 900); it reaches MAX at p = 900 MAX / (10 MAX - 10).
  const edge = (900 * MAX) / (10 * MAX - 10);
  const normal = [`${x(edge)},${y(MAX)}`, ...visible.map((p) => `${x(p.price)},${y(p.normal)}`)]
    .filter((_, i) => i > 0 || edge < first.price)
    .join(" ");
  // A step line: hold each multiple until the next price.
  const step = (side: "down" | "up") => {
    const points = profile.filter((p) => (side === "down" ? p.price <= 100 : p.price >= 100));
    let d = "";
    points.forEach((p, i) => {
      const px = x(p.price);
      const py = y(p.curve);
      if (i === 0) d += `M${px},${py}`;
      else d += `H${px}V${py}`;
    });
    return d;
  };
  return (
    <figure className="flex flex-col gap-3">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full"
        role="img"
        aria-label="Leverage by price for a $100 long at 10x. A normal perp's leverage climbs past 25x as price falls toward $90; Ramphub Perp's steps down to 7x, 5x and 3x, and up to 12x and 15x as price rises."
      >
        {[0, 5, 10, 15, 20, 25].map((l) => (
          <g key={l}>
            <line
              x1={PAD.left}
              x2={W - PAD.right}
              y1={y(l)}
              y2={y(l)}
              className="stroke-border"
              strokeWidth={1}
            />
            <text
              x={PAD.left - 6}
              y={y(l) + 3}
              textAnchor="end"
              className="fill-muted-foreground font-mono text-[9px]"
            >
              {l}x
            </text>
          </g>
        ))}
        {[90, 95, 100, 105, 110].map((p) => (
          <text
            key={p}
            x={x(p)}
            y={H - PAD.bottom + 14}
            textAnchor="middle"
            className="fill-muted-foreground font-mono text-[9px]"
          >
            ${p}
          </text>
        ))}
        <text x={x(100)} y={H - 4} textAnchor="middle" className="fill-muted-foreground text-[9px]">
          entry
        </text>
        <text x={x(90)} y={H - 4} textAnchor="middle" className="fill-floor text-[9px]">
          stop
        </text>
        <line
          x1={x(100)}
          x2={x(100)}
          y1={PAD.top}
          y2={H - PAD.bottom}
          className="stroke-muted-foreground"
          strokeDasharray="2 3"
        />
        <line
          x1={x(90)}
          x2={x(90)}
          y1={PAD.top}
          y2={H - PAD.bottom}
          className="stroke-floor"
          strokeWidth={2}
        />
        <polyline
          points={normal}
          fill="none"
          className="stroke-muted-foreground"
          strokeWidth={2}
          strokeDasharray="5 4"
        />
        <text x={x(edge) + 6} y={y(MAX) + 10} className="fill-muted-foreground text-[9px]">
          liquidated near $90
        </text>
        <path d={step("down")} fill="none" className="stroke-protect" strokeWidth={3} />
        <path d={step("up")} fill="none" className="stroke-boost" strokeWidth={3} />
      </svg>
      <figcaption className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span
            aria-hidden
            className="h-0.5 w-4 border-t-2 border-dashed border-muted-foreground"
          />
          Normal 10x perp
        </span>
        <span className="flex items-center gap-1.5">
          <span aria-hidden className="h-1 w-4 rounded bg-protect" />
          Steps down to protect you
        </span>
        <span className="flex items-center gap-1.5">
          <span aria-hidden className="h-1 w-4 rounded bg-boost" />
          Steps up when you&apos;re right
        </span>
      </figcaption>
    </figure>
  );
}
