import type { Metadata } from "next";

import { TradeTerminal } from "@/components/terminal/trade-terminal";

export const metadata: Metadata = { title: "Trade" };

export default function TradePage() {
  return <TradeTerminal />;
}
