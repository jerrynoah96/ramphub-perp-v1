import { cn } from "./cn";

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("animate-pulse rounded-md bg-muted", className)} />;
}

type Tone = "neutral" | "protect" | "boost" | "floor" | "gain" | "loss";

const TONES: Record<Tone, string> = {
  neutral: "bg-muted text-muted-foreground",
  protect: "bg-protect-soft text-protect",
  boost: "bg-boost-soft text-boost",
  floor: "bg-floor-soft text-floor",
  gain: "bg-gain/12 text-gain",
  loss: "bg-loss/12 text-loss",
};

export function Badge({
  tone = "neutral",
  className,
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & { tone?: Tone }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium",
        TONES[tone],
        className,
      )}
      {...props}
    />
  );
}

/** A label/value pair for stat rows. */
export function Stat({
  label,
  value,
  sub,
  className,
  valueClassName,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  sub?: React.ReactNode;
  className?: string;
  valueClassName?: string;
}) {
  return (
    <div className={cn("flex flex-col gap-0.5", className)}>
      <div className="flex items-center gap-1 text-xs text-muted-foreground">{label}</div>
      <div className={cn("font-mono text-lg font-semibold tabular-nums", valueClassName)}>
        {value}
      </div>
      {sub && <div className="text-xs text-muted-foreground">{sub}</div>}
    </div>
  );
}
