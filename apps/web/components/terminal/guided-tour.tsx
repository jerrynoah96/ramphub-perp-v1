"use client";

import { X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Button } from "../ui/button";
import { cn, focusRing } from "../ui/cn";

/** Set once the trade page's tour has been finished or skipped. */
export const TOUR_KEY = "bp-tour-done";
/** Set once the curve editor's tour has been finished or skipped. */
export const EDITOR_TOUR_KEY = "bp-editor-tour-done";

export interface TourStep {
  /** `data-tour` value of the element the step points at. */
  target: string;
  title: string;
  body: string;
}

/** The trade page, around one example: how protection moves leverage, the stop, what you keep, and where to change it. */
export const TRADE_STEPS: TourStep[] = [
  {
    target: "curve",
    title: "How protection works",
    body: "Say you open at 5x. If the price falls a little, your leverage drops to 3.5x; further down, to 2x. If it rises, it climbs to 6x, then 7x. Your money stays in the trade the whole time; only the size of your position changes. The plan below lists every price where that happens.",
  },
  {
    target: "floor",
    title: "Your stop-loss",
    body: "If the price reaches your stop-loss, the whole trade closes. It's an order on the exchange, so it works even if this app or its bot stops running.",
  },
  {
    target: "worst-case",
    title: "What you keep",
    body: "This is about what you'd get back if the price went straight to your stop. Under it, what a normal trade with the same leverage would keep. The difference is what protection saves you.",
  },
  {
    target: "customize",
    title: "Make it yours",
    body: "Pick Off for a normal trade, or one of the styles. Describe it lets you type your plan in plain words; Customize lets you place each level yourself.",
  },
];

/** Inside the curve editor: how to read it and how to change it. */
export const EDITOR_STEPS: TourStep[] = [
  {
    target: "editor-chart",
    title: "Reading the curve",
    body: "Price runs left to right; the line's height is your leverage at that price. Blue steps are protection: leverage drops as price falls toward your stop (orange). Purple steps are boost: leverage grows as the trade goes your way.",
  },
  {
    target: "editor-chart",
    title: "Moving a level",
    body: "Each circle is a price where your leverage changes. Drag it left or right to move that price. Click any flat step to select it; the selected zone is outlined.",
  },
  {
    target: "editor-zone",
    title: "Setting a zone's leverage",
    body: "This is the selected zone. Use − and + to change its leverage. When a level is selected you can remove it here.",
  },
  {
    target: "editor-add",
    title: "Adding a level",
    body: "+ Protection adds another step down below your entry. + Boost adds another step up above it.",
  },
  {
    target: "editor-summary",
    title: "In plain words",
    body: "Every rule your curve sets, written out, and it updates as you edit. If a zone could be liquidated before its next level, a red box under the chart says so, with a one-click fix.",
  },
];

function tourDone(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return true;
  }
}

function rememberDone(key: string) {
  try {
    localStorage.setItem(key, "1");
  } catch {
    // Private mode: the tour shows again next time.
  }
}

/**
 * Opens the tour the first time `active` is true (the page is shown, or the
 * editor opened); `replay` opens it again on demand.
 */
export function useTour(key: string = TOUR_KEY, active = true) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!active || tourDone(key)) return;
    const timer = setTimeout(() => setOpen(true), 400);
    return () => clearTimeout(timer);
  }, [key, active]);
  const close = useCallback(() => {
    rememberDone(key);
    setOpen(false);
  }, [key]);
  return { open, close, replay: useCallback(() => setOpen(true), []) };
}

interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

/**
 * A short tour pointing at one element after another. Skippable; not shown
 * again once finished or skipped. When the steps are inside a dialog, the
 * tour is drawn inside that dialog so it stays usable there.
 */
export function GuidedTour({
  open,
  onClose,
  steps = TRADE_STEPS,
}: {
  open: boolean;
  onClose: () => void;
  steps?: TourStep[];
}) {
  const [index, setIndex] = useState(0);
  const [box, setBox] = useState<Box | null>(null);
  const [frame, setFrame] = useState<HTMLElement | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const step = steps[Math.min(index, steps.length - 1)]!;
  const last = index >= steps.length - 1;

  useLayoutEffect(() => {
    if (!open) return;
    const el = document.querySelector<HTMLElement>(`[data-tour="${step.target}"]`);
    if (!el) return;
    const dialog = el.closest<HTMLElement>('[role="dialog"]');
    // On a phone the card goes above the target, so the target goes low.
    const narrow = window.innerWidth < 640;
    el.scrollIntoView({ block: narrow ? "end" : "center", behavior: "instant" as ScrollBehavior });
    const measure = () => {
      const r = el.getBoundingClientRect();
      setFrame(dialog);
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
  // Placed within the window, or within the dialog the steps are in, whose
  // own coordinates (and scroll) the tour is then drawn in.
  const bounds = frame
    ? frame.getBoundingClientRect()
    : {
        left: 0,
        top: 0,
        width: typeof window === "undefined" ? 1280 : window.innerWidth,
        height: typeof window === "undefined" ? 800 : window.innerHeight,
      };
  const shiftX = frame ? -bounds.left - frame.clientLeft : 0;
  const shiftY = frame ? -bounds.top - frame.clientTop + frame.scrollTop : 0;
  const target = { ...box, left: box.left - bounds.left, top: box.top - bounds.top };
  const width = Math.min(320, bounds.width - 32);
  const cardH = 260;
  const pad = 6;
  // Beside the target when there is room, otherwise below or above it,
  // lined up with it. Above, the card's bottom edge sits just over the
  // target whatever its height.
  let place: { left: number; top: number; above?: boolean };
  const under = Math.min(
    Math.max(16, target.left + (target.width - width) / 2),
    bounds.width - width - 16,
  );
  if (target.left > width + 32) {
    place = {
      left: target.left - width - 16,
      top: Math.min(Math.max(16, target.top), bounds.height - cardH),
    };
  } else if (bounds.width - target.left - target.width > width + 32) {
    place = {
      left: target.left + target.width + 16,
      top: Math.min(Math.max(16, target.top), bounds.height - cardH),
    };
  } else if (target.top + target.height + cardH < bounds.height) {
    place = { left: under, top: target.top + target.height + 12 };
  } else if (target.top - 12 - cardH >= 16) {
    place = { left: under, top: target.top - 12, above: true };
  } else {
    // No room either side (a tall target on a phone): pinned to the bottom,
    // fully visible, over the lower part of the target.
    place = { left: under, top: bounds.height - 16, above: true };
  }
  const position = frame ? "absolute" : "fixed";
  const style: React.CSSProperties = {
    position,
    left: place.left + bounds.left + shiftX,
    top: place.top + bounds.top + shiftY,
    ...(place.above ? { transform: "translateY(-100%)" } : {}),
  };

  const tour = (
    <>
      {/* Spotlight around the target; the page stays usable. */}
      <div
        aria-hidden
        className="pointer-events-none z-40 rounded-lg ring-2 ring-ring transition-all duration-200"
        style={{
          position,
          top: box.top - pad + shiftY,
          left: box.left - pad + shiftX,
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
        className="z-50 flex flex-col gap-3 rounded-lg border border-border bg-popover p-4 text-popover-foreground shadow-xl outline-none"
        style={{ ...style, width }}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <span className="text-[11px] text-muted-foreground">
              {index + 1} of {steps.length}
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
  return frame ? createPortal(tour, frame) : tour;
}
