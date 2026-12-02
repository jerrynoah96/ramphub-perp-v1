//! Eight-byte discriminators.
//!
//! Instructions use the Anchor/Rise convention `sha256("global:<name>")[..8]`,
//! accounts use `sha256("account:<Name>")[..8]`, computed at compile time.

use sha2_const_stable::Sha256;

pub const fn discriminator(preimage: &[u8]) -> [u8; 8] {
    let hash = Sha256::new().update(preimage).finalize();
    [
        hash[0], hash[1], hash[2], hash[3], hash[4], hash[5], hash[6], hash[7],
    ]
}

pub mod instruction {
    use super::discriminator;

    pub const INITIALIZE_CONFIG: [u8; 8] = discriminator(b"global:initialize_config");
    pub const UPDATE_CONFIG: [u8; 8] = discriminator(b"global:update_config");
    pub const SET_ADMIN: [u8; 8] = discriminator(b"global:set_admin");
    pub const CREATE_POLICY: [u8; 8] = discriminator(b"global:create_policy");
    pub const REBALANCE: [u8; 8] = discriminator(b"global:rebalance");
    pub const UPDATE_CURVE: [u8; 8] = discriminator(b"global:update_curve");
    pub const CLOSE_POLICY: [u8; 8] = discriminator(b"global:close_policy");
    pub const PARTIAL_CLOSE: [u8; 8] = discriminator(b"global:partial_close");
    pub const TOP_UP_TIPS: [u8; 8] = discriminator(b"global:top_up_tips");
    pub const WITHDRAW_TIPS: [u8; 8] = discriminator(b"global:withdraw_tips");
    /// Self-CPI used to record events in inner instructions.
    pub const EMIT_EVENT: [u8; 8] = discriminator(b"global:emit_event");

    // Simulated venue (feature `stub-venue` only).
    pub const STUB_INIT_MARKET: [u8; 8] = discriminator(b"global:stub_init_market");
    pub const STUB_SET_PRICE: [u8; 8] = discriminator(b"global:stub_set_price");
    pub const STUB_SET_LIQUIDITY: [u8; 8] = discriminator(b"global:stub_set_liquidity");
    pub const STUB_TRIGGER: [u8; 8] = discriminator(b"global:stub_trigger");
}

pub mod account {
    use super::discriminator;

    pub const CONFIG: [u8; 8] = discriminator(b"account:Config");
    pub const POLICY: [u8; 8] = discriminator(b"account:Policy");
    pub const STUB_MARKET: [u8; 8] = discriminator(b"account:StubMarket");
    pub const STUB_TRADER: [u8; 8] = discriminator(b"account:StubTrader");
}

pub mod event {
    use super::discriminator;

    pub const STEP: [u8; 8] = discriminator(b"event:Step");
}
