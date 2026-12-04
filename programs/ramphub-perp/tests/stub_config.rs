//! Global config: initialization guard, admin-only updates, fee cap, pause.
#![cfg(feature = "stub-venue")]

mod common;

use common::*;
use ramphub_perp::error::RamphubError;
use ramphub_perp::params::UpdateConfigParams;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;

fn update(fee: u16, paused: bool) -> UpdateConfigParams {
    UpdateConfigParams {
        max_price_age_slots: 25,
        flight_fee_bps: fee,
        flight_enabled: false,
        flight_builder_authority: [0; 32],
        flight_builder_trader_account: [0; 32],
        new_policies_paused: paused,
    }
}

#[test]
fn only_the_upgrade_authority_can_initialize_config() {
    let mut h = Harness::bare();
    let attacker = h.funded_signer();
    let mut ix = h.initialize_config_ix(25);
    ix.accounts[0] = AccountMeta::new(attacker.pubkey(), true);
    expect_error(h.send(&[ix], &[&attacker]), RamphubError::NotAdmin as u32);

    expect_ok(h.send(&[h.initialize_config_ix(25)], &[]));
    let config = h.config();
    assert_eq!(config.admin, h.admin.pubkey().to_bytes());
    assert_eq!(config.max_price_age_slots, 25);

    // Cannot be initialized twice.
    assert!(h.send(&[h.initialize_config_ix(25)], &[]).is_err());
}

#[test]
fn config_updates_are_admin_only_and_fee_is_capped() {
    let mut h = Harness::new(MarketConfig::default());
    let attacker = h.funded_signer();
    let ix = h.update_config_ix(&attacker.pubkey(), update(5, false));
    expect_error(h.send(&[ix], &[&attacker]), RamphubError::NotAdmin as u32);

    let ix = h.update_config_ix(&h.admin.pubkey(), update(11, false));
    expect_error(h.send(&[ix], &[]), RamphubError::FeeTooHigh as u32);

    let ix = h.update_config_ix(&h.admin.pubkey(), update(10, false));
    expect_ok(h.send(&[ix], &[]));
    assert_eq!(h.config().flight_fee_bps, 10);
}

#[test]
fn set_admin_needs_both_signatures() {
    let mut h = Harness::new(MarketConfig::default());
    let next = Keypair::new();
    h.svm.airdrop(&next.pubkey(), 1_000_000_000).unwrap();
    let ix = Instruction {
        program_id: PROGRAM_ID,
        accounts: vec![
            AccountMeta::new_readonly(h.admin.pubkey(), true),
            AccountMeta::new_readonly(next.pubkey(), true),
            AccountMeta::new(config_address(), false),
        ],
        data: ramphub_perp::discriminator::instruction::SET_ADMIN.to_vec(),
    };
    expect_ok(h.send(&[ix], &[&next]));
    assert_eq!(h.config().admin, next.pubkey().to_bytes());
}

#[test]
fn pause_blocks_new_policies_but_never_exits() {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    let keys = h.open(&owner, &create_params(1, 100 * USDC, fixture_curve()));

    let ix = h.update_config_ix(&h.admin.pubkey(), update(0, true));
    expect_ok(h.send(&[ix], &[]));

    let ix = h.create_policy_ix(
        &owner.pubkey(),
        &owner.usdc,
        &create_params(2, 100 * USDC, fixture_curve()),
    );
    expect_error(
        h.send(&[ix], &[&owner.keypair]),
        RamphubError::NewPoliciesPaused as u32,
    );

    // Existing policies keep working: rebalance and close.
    h.advance_slots(1);
    h.set_price(ticks(97.0));
    let crank = h.funded_signer();
    expect_ok(h.rebalance(&crank, &keys));
    let ix = h.close_policy_ix(&owner.pubkey(), &keys, &owner.usdc, 100);
    expect_ok(h.send(&[ix], &[&owner.keypair]));
}

/// REVIEW.md L-1: lamports sent to the config address before it exists, below
/// or above rent, do not block initialising it.
#[test]
fn a_prefunded_config_address_still_initialises() {
    for donation in [1_000_000u64, 10_000_000] {
        let mut h = Harness::bare();
        h.svm.airdrop(&config_address(), donation).unwrap();
        expect_ok(h.send(&[h.initialize_config_ix(25)], &[]));
        let account = h.svm.get_account(&config_address()).unwrap();
        assert_eq!(account.owner, PROGRAM_ID, "donation {donation}");
        assert_eq!(h.config().admin, h.admin.pubkey().to_bytes());
        // Still exactly once.
        assert!(h.send(&[h.initialize_config_ix(25)], &[]).is_err());
    }
}

/// REVIEW.md L-1: the same for a policy address.
#[test]
fn a_prefunded_policy_address_still_opens() {
    let mut h = Harness::new(MarketConfig::default());
    let owner = h.new_owner(1_000 * USDC);
    h.svm
        .airdrop(&policy_address(&owner.pubkey(), 1), 5_000_000)
        .unwrap();
    let keys = h.open(&owner, &create_params(1, 100 * USDC, fixture_curve()));
    assert_eq!(h.policy(&keys.policy).owner, owner.pubkey().to_bytes());
}

#[test]
fn the_price_age_limit_stays_within_its_bounds() {
    // D-061: the admin can relax staleness to about a minute, no further.
    use ramphub_perp::state::config::{MAX_MAX_PRICE_AGE_SLOTS, MIN_MAX_PRICE_AGE_SLOTS};
    let mut h = Harness::new(MarketConfig::default());
    let with_age = |slots| UpdateConfigParams {
        max_price_age_slots: slots,
        ..update(0, false)
    };
    for slots in [
        MIN_MAX_PRICE_AGE_SLOTS - 1,
        MAX_MAX_PRICE_AGE_SLOTS + 1,
        1_500,
    ] {
        let ix = h.update_config_ix(&h.admin.pubkey(), with_age(slots));
        expect_error(h.send(&[ix], &[]), RamphubError::InvalidConfig as u32);
    }
    let ix = h.update_config_ix(&h.admin.pubkey(), with_age(MAX_MAX_PRICE_AGE_SLOTS));
    expect_ok(h.send(&[ix], &[]));
    assert_eq!(h.config().max_price_age_slots, MAX_MAX_PRICE_AGE_SLOTS);
}
