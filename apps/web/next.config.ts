import type { NextConfig } from "next";

const dev = process.env.NODE_ENV !== "production";
const named = process.env.NEXT_PUBLIC_CLUSTER;
const cluster: "localnet" | "devnet" | "mainnet" =
  named === "mainnet" || named === "devnet" ? named : "localnet";

/** Origin of `url` and its WebSocket twin, for `connect-src`. */
function origins(url: string | undefined): string[] {
  if (!url) return [];
  const { protocol, host } = new URL(url);
  const ws = protocol === "https:" ? "wss:" : "ws:";
  return [`${protocol}//${host}`, `${ws}//${host}`];
}

/**
 * Every host the browser talks to, from the same variables as `lib/config.ts`:
 * the RPC, the indexer, Phoenix's public API (data and onboarding) and, on the
 * local cluster, its control API.
 */
const connectSources = [
  "'self'",
  ...origins(
    (process.env.NEXT_PUBLIC_RPC_URL || undefined) ??
      (cluster === "mainnet"
        ? "https://api.mainnet-beta.solana.com"
        : cluster === "devnet"
          ? "https://api.devnet.solana.com"
          : "http://127.0.0.1:8899"),
  ),
  ...origins(
    (process.env.NEXT_PUBLIC_INDEXER_URL || undefined) ??
      (cluster === "localnet" ? "http://127.0.0.1:8787" : undefined),
  ),
  ...origins(
    (process.env.NEXT_PUBLIC_PHOENIX_API_URL || undefined) ?? "https://perp-api.phoenix.trade",
  ),
  ...(cluster === "localnet"
    ? origins(
        (process.env.NEXT_PUBLIC_LOCALNET_CONTROL_URL || undefined) ?? "http://127.0.0.1:8788",
      )
    : cluster === "devnet"
      ? origins(process.env.NEXT_PUBLIC_LOCALNET_CONTROL_URL || undefined)
      : []),
];

/**
 * Google sign-in through Privy (D-055), only when an app is configured: its
 * API and the embedded wallet's frame live on auth.privy.io, its Solana RPCs
 * on rpc.privy.systems, and its bot check (if enabled in Privy's dashboard)
 * on Cloudflare Turnstile.
 */
const privy = Boolean(process.env.NEXT_PUBLIC_PRIVY_APP_ID);
// Privy also reads WalletConnect's public wallet directory when it starts,
// even with its own wallet connections off.
const privyConnect = privy
  ? [
      "https://auth.privy.io",
      "https://*.rpc.privy.systems",
      "wss://*.rpc.privy.systems",
      "https://explorer-api.walletconnect.com",
    ]
  : [];
const privyFrames = privy ? ["https://auth.privy.io", "https://challenges.cloudflare.com"] : [];
const privyScripts = privy ? ["https://challenges.cloudflare.com"] : [];

/** Deposits from other chains through Aurora Intents (D-057), when configured. */
const auroraConnect = process.env.NEXT_PUBLIC_AURORA_APP_KEY
  ? ["https://intents-api.aurora.dev"]
  : [];

/**
 * A page that asks wallets to sign must not be framed (clickjacking) and
 * should only load code from itself and talk to the hosts above. Next.js
 * needs inline scripts without nonces, and eval in development. Market logos
 * come from Phoenix's metadata on any HTTPS host.
 */
const contentSecurityPolicy = [
  "default-src 'self'",
  ["script-src 'self' 'unsafe-inline'", ...(dev ? ["'unsafe-eval'"] : []), ...privyScripts].join(
    " ",
  ),
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  `connect-src ${[...new Set([...connectSources, ...privyConnect, ...auroraConnect])].join(" ")}`,
  ["frame-src 'self'", ...privyFrames].join(" "),
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  ...(dev ? [] : [{ key: "Strict-Transport-Security", value: "max-age=31536000" }]),
];

const config: NextConfig = {
  reactStrictMode: true,
  // NEXT_PUBLIC_DEMO=1 hides the development badge, for recording a demo.
  ...(process.env.NEXT_PUBLIC_DEMO === "1" ? { devIndicators: false as const } : {}),
  poweredByHeader: false,
  // The workspace packages ship TypeScript sources.
  transpilePackages: ["@ramphub-perp/sdk", "@ramphub-perp/curve-math"],
  turbopack: {
    root: new URL("../..", import.meta.url).pathname,
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default config;
