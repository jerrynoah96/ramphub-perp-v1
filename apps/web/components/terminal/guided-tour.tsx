"use client";

import { X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { Button } from "../ui/button";
import { cn, focusRing } from "../ui/cn";

/** Set once the tour has been finished or skipped. */
export const TOUR_KEY = "bp-tour-done";

interface TourStep {
  /** `data-tour` value of the element the step points at. */
  target: string;
  title: string;
  body: string;
}

const STEPS: TourStep[] = [
  {
    target: "curve",
    title: "Your leverage curve",
    body: "Pick a protection style. Your leverage steps down at set prices if the trade goes against you, and up if it goes your way. All your money stays in the trade.",
  },
  {
    target: "floor",
    title: "The floor",
    body: "Your stop rests on Phoenix as an order for the whole position and is resized at every step, so it holds even if nothing else ever runs.",
  },
  {
    target: "worst-case",
    title: "The worst case",
    body: "About what you'd leave with if price went straight to your stop from here, after fees. It updates as you change anything.",
  },
];

function tourDone(): boolean {
  try {
    return localStorage.getItem(TOUR_KEY) === "1";
  } catch {
    return true;
  }
}

function rememberDone() {
  try {
    localStorage.setItem(TOUR_KEY, "1");
  } catch {
    // Private mode: the tour shows again next time.
  }
}

/** Opens the tour on the first visit; `replay` opens it again on demand. */
export function useTour() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (tourDone()) return;
    const timer = setTimeout(() => setOpen(true), 400);
    return () => clearTimeout(timer);
  }, []);
  const close = useCallback(() => {
    rememberDone();
    setOpen(false);
  }, []);
  return { open, close, replay: useCallback(() => setOpen(true), []) };
}

interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

/**
 * A three-step introduction to the curve, the floor and the worst-case
 * number, pointing at each in the order ticket. Skippable; not shown again
 * once finished or skipped.
 */
export function GuidedTour({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [index, setIndex] = useState(0);
  const [box, setBox] = useState<Box | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const step = STEPS[index]!;
  const last = index === STEPS.length - 1;

  useLayoutEffect(() => {
    if (!open) return;
    const el = document.querySelector<HTMLElement>(`[data-tour="${step.target}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
    const measure = () => {
      const r = el.getBoundingClientRect();
      setBox({ top: r.top, left: r.left, width: r.width, height: r.height });
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    const timer = setInterval(measure, 500);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      clearInterval(timer);
    };
  }, [open, step.target]);

  useEffect(() => {
    if (open) card.current?.focus();
  }, [open, index]);

  if (!open || !box) return null;

  const finish = () => {
    setIndex(0);
    onClose();
  };
  // Beside the target on wide screens, otherwise above or below it.
  const viewportW = typeof window === "undefined" ? 1280 : window.innerWidth;
  const viewportH = typeof window === "undefined" ? 800 : window.innerHeight;
  const width = Math.min(320, viewportW - 32);
  const pad = 6;
  let style: React.CSSProperties;
  if (box.left > width + 32) {
    style = {
      left: box.left - width - 16,
      top: Math.min(Math.max(16, box.top), viewportH - 220),
    };
  } else if (box.top + box.height + 220 < viewportH) {
    style = {
      left: 16 + Math.max(0, (viewportW - 32 - width) / 2),
      top: box.top + box.height + 12,
    };
  } else {
    style = {
      left: 16 + Math.max(0, (viewportW - 32 - width) / 2),
      top: Math.max(16, box.top - 212),
    };
  }

  return (
    <>
      {/* Spotlight around the target; the page stays usable. */}
      <div
        aria-hidden
        className="pointer-events-none fixed z-40 rounded-lg ring-2 ring-ring transition-all duration-200"
        style={{
          top: box.top - pad,
          left: box.left - pad,
          width: box.width + pad * 2,
          height: box.height + pad * 2,
          boxShadow: "0 0 0 9999px rgb(0 0 0 / 0.45)",
        }}
      />
      <div
        ref={card}
        role="dialog"
        aria-modal="false"
        aria-labelledby="tour-title"
        aria-describedby="tour-body"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape") finish();
          if (e.key === "ArrowRight" && !last) setIndex(index + 1);
          if (e.key === "ArrowLeft" && index > 0) setIndex(index - 1);
        }}
        className="fixed z-50 flex flex-col gap-3 rounded-lg border border-border bg-popover p-4 text-popover-foreground shadow-xl outline-none"
        style={{ ...style, width }}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <span className="text-[11px] text-muted-foreground">
              {index + 1} of {STEPS.length}
            </span>
            <h2 id="tour-title" className="text-[15px] font-semibold">
              {step.title}
            </h2>
          </div>
          <button
            type="button"
            onClick={finish}
            aria-label="Close the tour"
            className={cn("rounded p-1 text-muted-foreground hover:text-foreground", focusRing)}
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
        <p id="tour-body" className="text-[13px] leading-5 text-muted-foreground">
          {step.body}
        </p>
        <div className="flex items-center justify-between gap-2">
          <Button variant="ghost" size="sm" onClick={finish}>
            Skip tour
          </Button>
          <div className="flex gap-2">
            {index > 0 && (
              <Button variant="outline" size="sm" onClick={() => setIndex(index - 1)}>
                Back
              </Button>
            )}
            <Button size="sm" onClick={() => (last ? finish() : setIndex(index + 1))}>
              {last ? "Got it" : "Next"}
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}
