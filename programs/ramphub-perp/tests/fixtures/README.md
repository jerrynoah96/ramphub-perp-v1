# Test fixtures

`mainnet-perp-asset-map.prefix.bin` is the header and the 45 used slots of the
Phoenix mainnet `PerpAssetMap` account at slot 428272682, taken from
`rise/rust/litesvm-test/test-fixtures/sdk-account-fixtures.json` in
[ellipsis-labs/rise-public](https://github.com/ellipsis-labs/rise-public) (MIT,
Copyright (c) 2026 Ellipsis Labs). The unused tail of the 1,622,064-byte
account is all zeros; tests pad it back before decoding.
