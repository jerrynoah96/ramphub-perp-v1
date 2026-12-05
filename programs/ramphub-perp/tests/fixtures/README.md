# Test fixtures

`mainnet-perp-asset-map.prefix.bin` is the header and the 45 used slots of the
Phoenix mainnet `PerpAssetMap` account at slot 428272682, taken from
`rise/rust/litesvm-test/test-fixtures/sdk-account-fixtures.json` in
[ellipsis-labs/rise-public](https://github.com/ellipsis-labs/rise-public) (MIT,
Copyright (c) 2026 Ellipsis Labs). The unused tail of the 1,622,064-byte
account is all zeros; tests pad it back before decoding.

`mainnet-perp-asset-map-477694654.prefix.bin` is the header and the 117 used
slots of the same account at slot 477694654, after Phoenix's late-2026
upgrade, and `mainnet-global-config-477695073.bin` the global configuration
at slot 477695073. Both were read from a public mainnet RPC
(`getAccountInfo`); the unused tail of the map is all zeros.

`mainnet-global-config.bin` is the Phoenix mainnet global configuration
account (`2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ`) at slot 452732337,
and `mainnet-exchange-keys.json` is the Phoenix API's
`GET /v1/view/exchange/keys` response fetched at the same time. The SDK tests
check that the API keys agree with the on-chain configuration.
