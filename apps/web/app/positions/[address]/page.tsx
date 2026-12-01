import type { Metadata } from "next";

import { PositionScreen } from "@/components/positions/position-screen";

export const metadata: Metadata = { title: "Position" };

export default async function PositionPage({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  return <PositionScreen address={address} />;
}
