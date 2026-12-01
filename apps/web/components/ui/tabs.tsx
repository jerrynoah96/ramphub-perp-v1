"use client";

import { useId, useRef } from "react";

import { cn, focusRing } from "./cn";

export interface TabItem<T extends string> {
  value: T;
  label: React.ReactNode;
}

/** Underlined panel tabs (arrow keys move between them). */
export function Tabs<T extends string>({
  label,
  items,
  value,
  onChange,
  className,
  end,
}: {
  label: string;
  items: TabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
  /** Extra content on the right of the tab strip. */
  end?: React.ReactNode;
}) {
  const id = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (from: number, delta: number) => {
    const next = (from + delta + items.length) % items.length;
    onChange(items[next]!.value);
    refs.current[next]?.focus();
  };
  return (
    <div className={cn("flex h-10 items-stretch border-b border-border", className)}>
      <div role="tablist" aria-label={label} className="flex items-stretch overflow-x-auto">
        {items.map((item, i) => {
          const selected = item.value === value;
          return (
            <button
              key={item.value}
              ref={(el) => {
                refs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`${id}-${item.value}`}
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange(item.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowRight") move(i, 1);
                if (e.key === "ArrowLeft") move(i, -1);
              }}
              className={cn(
                "flex shrink-0 items-center gap-1.5 px-3 text-[12px] font-medium whitespace-nowrap transition-colors duration-150",
                focusRing,
                selected
                  ? "text-foreground shadow-[inset_0_-2px_0_var(--foreground)]"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {item.label}
            </button>
          );
        })}
      </div>
      {end && <div className="ml-auto flex items-center gap-2 pr-2">{end}</div>}
    </div>
  );
}
