//! Phoenix `UpdateTraderPreferenceBits`, encoded in place.
//!
//! Phoenix's 2026 upgrade (Rise 0.9.0) copies the parent trader's preference
//! bits onto an isolated child when it is synced, so the
//! `disable_collateral_sweep` preference requested at registration is lost.
//! Rise 0.9.0 adds `update_trader_preference_bits` to set it, but only as an
//! off-chain builder, with no CPI wrapper; the program encodes this one call
//! itself and unit tests compare its bytes and accounts with
//! `update_trader_preference_bits::create_update_trader_preference_bits_ix`.

use phoenix_rise::ix::PhoenixInstruction;

/// Discriminant, then a borsh `Vec<{ target: u8, set: bool }>` with one
/// toggle: `CollateralSweep` (0) set to `false`, which disables
/// permissionless child-to-parent sweeps.
pub const DISABLE_COLLATERAL_SWEEP_LEN: usize = 8 + 4 + 2;

pub const fn disable_collateral_sweep_data() -> [u8; DISABLE_COLLATERAL_SWEEP_LEN] {
    let discriminant = PhoenixInstruction::UpdateTraderPreferenceBits.discriminant();
    let mut out = [0u8; DISABLE_COLLATERAL_SWEEP_LEN];
    let mut i = 0;
    while i < 8 {
        out[i] = discriminant[i];
        i += 1;
    }
    // One toggle (u32 little endian), target 0, set false.
    out[8] = 1;
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use phoenix_rise::ix::update_trader_preference_bits::{
        TraderPreferenceToggleTarget, UpdateTraderPreferenceBitsParams,
        create_update_trader_preference_bits_ix,
    };
    use solana_pubkey::Pubkey;

    fn rise(wallet: Pubkey, trader: Pubkey) -> phoenix_rise::ix::types::Instruction {
        create_update_trader_preference_bits_ix(
            UpdateTraderPreferenceBitsParams::builder()
                .trader_wallet(wallet)
                .trader_account(trader)
                .toggle(TraderPreferenceToggleTarget::CollateralSweep, false)
                .build()
                .unwrap(),
        )
        .unwrap()
    }

    #[test]
    fn bytes_match_rise() {
        let ix = rise(Pubkey::new_unique(), Pubkey::new_unique());
        assert_eq!(ix.data.as_slice(), &disable_collateral_sweep_data());
    }

    /// The account order `disable_child_sweeps` passes: program, log
    /// authority, global configuration, wallet (signer), wallet again (the
    /// permission slot), trader account (writable).
    #[test]
    fn accounts_match_rise() {
        let (wallet, trader) = (Pubkey::new_unique(), Pubkey::new_unique());
        let ix = rise(wallet, trader);
        let metas: Vec<_> = ix
            .accounts
            .iter()
            .map(|m| (m.pubkey, m.is_signer, m.is_writable))
            .collect();
        assert_eq!(metas.len(), 6);
        assert_eq!(metas[3], (wallet, true, false));
        assert_eq!(metas[4], (wallet, false, false));
        assert_eq!(metas[5], (trader, false, true));
        for meta in &metas[..3] {
            assert!(!meta.1 && !meta.2);
        }
    }
}
