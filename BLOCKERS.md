# Blockers

Items only the project owner can provide. Each entry lists exactly what is needed
and the command to run once it is supplied. Resolving any of these is a
configuration change; no new code should be required.

## B-001 Phoenix protocol programs for the local test harness (network)

**Status:** open

**What is blocked:** integration tests against the real Phoenix programs
(`phoenix-rise-litesvm-test` with `PHOENIX_MAINNET_BPF_PROGRAMS=1`). The harness
downloads the deployed Phoenix Eternal, Ember, Hawkeye, Flight and Flicker
program binaries from a Solana mainnet RPC. The cloud environment used for
development denies every Solana RPC host (`api.mainnet-beta.solana.com`,
`api.devnet.solana.com` and all public alternatives returned a policy denial).

**Needed (either one):**

1. Allow `api.mainnet-beta.solana.com` (or another mainnet RPC host) in the
   environment's network settings, or run the tests on a machine with normal
   internet access.
2. Or point the harness at an RPC you control:
   `export PHOENIX_MAINNET_RPC_URL=https://<your-rpc-host>/<key>`

**Command once supplied:**

```sh
scripts/test-integration.sh          # fetches + caches the BPFs, runs all program integration tests
```

The fetched binaries are cached under `.phoenix-bpf/` (git-ignored) for 24 hours.

## B-002 Phoenix public market data API (network)

**Status:** open (does not block the build)

`perp-api.phoenix.trade` is also denied in the development environment. The
frontend uses it for markets, prices, depth and candles, and falls back to
bundled sample data when it is unreachable, so every screen and test still
works offline. No action is needed unless you want live data during local
development from this environment.
