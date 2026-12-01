# Decisions

Every non-trivial decision, why it was made, and the alternatives rejected.
Newest entries are appended at the bottom.

## D-001 On-chain framework: Pinocchio, not Anchor

**Decision:** write the `ramphub_perp` program with Pinocchio 0.9.3.

**Why:**

- The Phoenix Rise CPI surface (`phoenix-rise` with the `cpi` feature) is built
  on Pinocchio: its typed wrappers (`ix::cpi::phoenix::PlaceMarketOrder`,
  `PlacePositionConditionalOrder`, `PhoenixDeposit`, ...) take
  `pinocchio::account_info::AccountInfo` and expose `invoke_signed` with
  Pinocchio `Signer` seeds. All three official on-chain CPI examples
  (`example-program`, `close-position-and-withdraw`, `trader-onboarder`) are
  Pinocchio programs.
- Anchor uses `solana_program::AccountInfo`, which is a different type. Using
  the Rise wrappers from Anchor would need unsafe conversions or re-encoding
  every Phoenix instruction by hand, which is exactly what the brief forbids.
- Compute budget matters: a rebalance performs a market order plus conditional
  order maintenance plus margin reads in one transaction. Pinocchio has no
  per-account deserialization overhead.

**Rejected:** Anchor 0.31+ (IDL generation and account constraints are
convenient, but the AccountInfo type mismatch with the Rise CPI helpers and the
compute overhead outweigh them). We hand-write a JSON IDL-style description of
the instructions for the TypeScript client instead.

## D-002 Solana toolchain

**Decision:** Agave 4.2.2 release binaries with `cargo-build-sbf` 4.1.0 and
platform-tools v1.54 (rustc 1.89 for `sbpf-solana-solana`).

**Why:** the Rise crates require Rust 1.89 and edition 2024; platform-tools
v1.54 is the first line that ships a matching SBF rustc. The Rise
`example-program` builds cleanly with this toolchain (verified, 189 KB `.so`).
The binaries were taken from the Agave GitHub release because
`release.anza.xyz` is not reachable from the development environment.

## D-003 Rise crates from crates.io, pinned

**Decision:** depend on `phoenix-rise`, `phoenix-rise-litesvm-test` and friends
at `=0.6.12` from crates.io instead of a path to a Rise checkout.

**Why:** reproducible builds for anyone cloning the repository; exact pins
protect against layout changes in a fast-moving SDK. Upgrading is a one-line
change followed by the integration suite.

## D-004 Repository layout

Monorepo with a Cargo workspace (`crates/`, `programs/`, `apps/crank` helpers)
and a pnpm workspace (`packages/`, `apps/`). Shared curve-math test vectors live
in `test-vectors/` and are consumed by both the Rust and TypeScript test suites.

## D-005 Commit identity and signing

Commits are authored and committed as `jerrynoah96 <newcreationjerry96@gmail.com>`
(the email on the GitHub account, confirmed through the GitHub API) using a
repository-local git config. The development container's global config signs
commits with a key registered to a different identity, which would show as
unverified under this author, so commit signing is disabled in the repository
config.
