import type { Metadata } from "next";

import { TradeScreen } from "@/components/trade/trade-screen";

export const metadata: Metadata = { title: "New protected trade" };

export default function TradePage() {
  return <TradeScreen />;
}
