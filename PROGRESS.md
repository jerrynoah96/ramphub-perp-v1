# Progress

## Milestones

| #   | Milestone                                                        | Status      | Tag |
| --- | ---------------------------------------------------------------- | ----------- | --- |
| 0   | Repository bootstrap (identity, attribution, hooks, docs)        | in progress |     |
| 1   | Research and spike                                               | in progress |     |
| 2   | `curve-math` (Rust + TypeScript) with shared vectors             | not started |     |
| 3   | Program accounts and instructions, Phoenix CPI stubbed           | not started |     |
| 4   | Phoenix CPI integration on the local harness                     | not started |     |
| 5   | Flight Code integration and fee config                           | not started |     |
| 6   | Crank bot and indexer                                            | not started |     |
| 7   | Frontend: new trade, curve editor, what-if, position, close      | not started |     |
| 8   | Replay page                                                      | not started |     |
| 9   | Usability acceptance tests and polish                            | not started |     |
| 10  | Threat model, fuzz and property tests, security checklist        | not started |     |
| 11  | Devnet or mainnet smoke test                                     | not started |     |
| 12  | README, architecture, trust model, roadmap, demo script          | not started |     |

## Done

- Read the Rise SDK docs and the three on-chain CPI examples.
- Installed the Solana SBF toolchain and built the Rise `example-program`.

## Next

- Commit the repository skeleton.
- Finish the PDA-trader spike design and start `crates/curve-math`.

## Known issues

- Integration tests against real Phoenix programs cannot run in the development
  environment until B-001 in `BLOCKERS.md` is resolved.
