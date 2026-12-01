import type { Metadata } from "next";
import Link from "next/link";

import { PositionsList } from "@/components/positions/positions-list";

export const metadata: Metadata = { title: "Your positions" };

export default function PositionsPage() {
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 pb-24 pt-6 md:px-6 md:pt-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h1 className="text-3xl font-semibold tracking-tight">Your positions</h1>
        <Link
          href="/trade"
          className="text-sm font-medium text-protect underline-offset-4 hover:underline"
        >
          New protected trade
        </Link>
      </div>
      <PositionsList />
    </div>
  );
}
