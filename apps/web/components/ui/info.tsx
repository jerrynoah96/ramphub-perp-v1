"use client";

import * as Popover from "@radix-ui/react-popover";
import { Info as InfoIcon } from "lucide-react";

import { cn, focusRing } from "./cn";

/**
 * A one-line explanation behind a small "i": opens on tap or click (touch
 * has no hover) and on keyboard focus + Enter.
 */
export function Info({ children, label }: { children: React.ReactNode; label: string }) {
  return (
    <Popover.Root>
      <Popover.Trigger
        aria-label={`About ${label}`}
        className={cn(
          "-m-2 inline-flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground hover:text-foreground",
          focusRing,
        )}
      >
        <InfoIcon className="h-3.5 w-3.5" aria-hidden />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          sideOffset={4}
          collisionPadding={12}
          className="z-50 max-w-72 rounded-md border border-border bg-popover px-3 py-2 text-xs leading-5 text-popover-foreground shadow-md"
        >
          {children}
          <Popover.Arrow className="fill-popover" />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
