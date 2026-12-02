import type { Metadata } from "next";

import { ReplayScreen } from "@/components/replay/replay-screen";

export const metadata: Metadata = { title: "Replay" };

export default function ReplayPage() {
  return <ReplayScreen />;
}
