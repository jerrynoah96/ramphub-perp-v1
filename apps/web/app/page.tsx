import { ACCOUNT_DISCRIMINATORS } from "@ramphub-perp/sdk";
import { DEFAULT_BAND_BPS } from "@ramphub-perp/curve-math";

export default function Home() {
  return (
    <main className="p-8">
      <h1 className="text-3xl font-semibold tracking-tight">Ramphub Perp</h1>
      <p className="font-mono tabular-nums">
        {ACCOUNT_DISCRIMINATORS.policy.length} {DEFAULT_BAND_BPS}
      </p>
    </main>
  );
}
