# Ramphub Perp

A normal perp gets riskier when you're wrong and safer when you're right.
Ramphub Perp lets you choose the reverse.

Ramphub Perp is a Solana program that wraps a Phoenix Perps position in a
leverage curve: leverage steps down at price checkpoints as a trade moves
against you and steps back up as it moves in your favour, while all of your
capital stays in the trade. A native stop-loss order always rests on Phoenix,
so the floor holds even if nobody ever cranks the position again.

The full documentation (architecture, setup, how the curve works, trust model,
roadmap and demo script) is being written as the project progresses. See
`PROGRESS.md` for the current state.

## Development setup

```sh
scripts/install-hooks.sh   # git hooks + pinned gitleaks
```
