import type { Metadata } from "next";
import Link from "next/link";
import { Plus } from "lucide-react";

import { PositionsList } from "@/components/positions/positions-list";

export const metadata: Metadata = { title: "Your positions" };

export default function PositionsPage() {
  return (
    <div className="flex w-full flex-col pb-24">
      <div className="flex h-14 items-center justify-between gap-3 border-b border-border px-3 md:px-4">
        <h1 className="text-[15px] font-semibold">Your positions</h1>
        <Link
          href="/trade"
          className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-[13px] font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Plus className="h-4 w-4" aria-hidden />
          New protected trade
        </Link>
      </div>
      <PositionsList />
    </div>
  );
}
