# Devnet demo

A public, clickable demo on Solana devnet (D-058). Phoenix is not on devnet,
so the program runs with the simulated venue: real program, crank, app and
wallets, a simulated exchange that follows Phoenix's live prices, and test
money only. Never mainnet.

## Pieces

| Piece     | What                                                                        | Where               |
| --------- | --------------------------------------------------------------------------- | ------------------- |
| Program   | `--features devnet-demo`, id `4P8KChwCuzxBiS39RGLYQNtZd3eAGZ4d3Bhp46EqdsrV` | devnet              |
| `control` | `ramphub-localnet serve --public`: prices, history, test-funds faucet       | Railway, public URL |
| `crank`   | `ramphub-crank --venue stub`                                                | Railway, no URL     |
| `web`     | the app built with `NEXT_PUBLIC_CLUSTER=devnet`                             | Railway, public URL |

Keys (throwaway, git-ignored, in `keys/devnet/`):

- `deployer.json`: pays for the deploy, upgrade authority, config admin.
  Stays on this machine.
- `operator.json`: sets the demo's prices and mints visitors' test USDC
  (1,000 each; no SOL, D-065). Lives in the `control` service as
  `RAMPHUB_OPERATOR_KEY`.
- `crank.json`: the crank's fee payer; earns the tips. Lives in the `crank`
  service as `RAMPHUB_CRANK_KEYPAIR`.
- `program.json`: the program id.

## Set up the program

Send about 5 devnet SOL to the deployer (`solana-keygen pubkey
keys/devnet/deployer.json`; https://faucet.solana.com), then:

```sh
deploy/devnet/setup.sh
```

It builds, deploys (about 1.5 SOL of rent), gives the operator 2 SOL and the
crank 0.3 SOL, and writes `config/devnet-demo.json` (addresses only; commit
it). Re-running it upgrades the program and skips what is already set up.
Rehearse it on a local validator first:

```sh
solana-test-validator --reset --clone-feature-set --url devnet
solana airdrop 10 "$(solana-keygen pubkey keys/devnet/deployer.json)" --url http://127.0.0.1:8899
deploy/devnet/setup.sh --rpc http://127.0.0.1:8899 --use-rpc --out /tmp/devnet-demo.json
```

## Host it on Railway

One Railway project of its own, with three services built from the
repository root. Railway cannot pick a stage of a multi-stage Dockerfile, so
each service has its own Dockerfile here, chosen with the service variable
`RAILWAY_DOCKERFILE_PATH`.

| Service   | `RAILWAY_DOCKERFILE_PATH`          | Other variables                                                                                                                                                                          |
| --------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `control` | `deploy/devnet/control.Dockerfile` | `RAMPHUB_OPERATOR_KEY` (contents of `operator.json`), `RAMPHUB_RPC_URL` (optional, default devnet)                                                                                       |
| `crank`   | `deploy/devnet/crank.Dockerfile`   | `RAMPHUB_RPC_URL=https://api.devnet.solana.com`, `RAMPHUB_CRANK_KEYPAIR` (contents of `crank.json`), `RAMPHUB_VENUE=stub`, `RAMPHUB_PROGRAM_ID=<program id>`, `RAMPHUB_INTERVAL_MS=4000` |
| `web`     | `deploy/devnet/web.Dockerfile`     | `NEXT_PUBLIC_CLUSTER=devnet`, `NEXT_PUBLIC_LOCALNET_CONTROL_URL=<control's URL>`, `NEXT_PUBLIC_PROGRAM_ID=<program id>`, `NEXT_PUBLIC_PRIVY_APP_ID` (Google sign-in)                     |

Railway passes service variables to Docker builds as build arguments, which
is how the web app gets its public settings. After `web` has its URL, add
that domain to the Privy app's allowed domains, or Google sign-in is refused.

## Keep it running

- Devnet SOL: the price feed spends about 0.09 SOL a day from the operator,
  and each new visitor's test USDC account about 0.002 SOL. Visitors get
  their own SOL from https://faucet.solana.com, which the app links to
  (D-065). Check with `solana balance <operator> --url devnet` and top it up
  from the faucet.
- The public devnet RPC rate-limits by caller. If the crank or the feed logs
  429 errors, set `RAMPHUB_RPC_URL` (and `NEXT_PUBLIC_RPC_URL` on `web`) to
  a devnet endpoint from an RPC provider.
- A price held through the control API's `/price` returns to Phoenix's live
  price after 10 minutes (`--hold-minutes`). The app no longer has a panel
  for it (D-069).
