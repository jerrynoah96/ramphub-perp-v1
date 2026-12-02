//! Property tests on instruction sequences against the simulated venue: random
//! price moves, permissionless rebalances by different signers, native floor
//! triggers, owner curve edits, attacker attempts, tip top-ups and slot jumps
//! (stale prices), with invariants checked after every operation and a full
//! owner close at the end.
#![cfg(feature = "stub-venue")]

mod common;

use common::*;
use proptest::prelude::*;
use ramphub_perp::events::StepAction;
use ramphub_perp::params::UpdateCurveParams;
use ramphub_perp::state::policy::PolicyStatus;
use ramphub_perp::venue::VenueParams;
use solana_keypair::Keypair;
use solana_signer::Signer;

#[derive(Clone, Debug)]
enum Op {
    /// Move the mark to this price (USD) in a new slot.
    Price(f64),
    /// A rebalance by crank `0` or `1`.
    Rebalance(usize),
    /// Anyone tries the native floor.
    Trigger,
    /// The owner edits the curve: pullback on or off.
    Edit { pullback: bool },
    /// The attacker tries close (to themselves), tips and a curve edit.
    Attack,
    /// Anyone tops up the tips.
    TopUp,
    /// Time passes without a price (can make the mark stale).
    Slots(u64),
    /// Anyone records the state without trading (REVIEW.md L-4).
    Record,
    /// The owner takes out this share, in bps (D-053).
    Partial(u16),
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        4 => (85.0f64..115.0).prop_map(|p| Op::Price((p * 100.0).round() / 100.0)),
        4 => (0usize..2).prop_map(Op::Rebalance),
        1 => Just(Op::Trigger),
        1 => any::<bool>().prop_map(|pullback| Op::Edit { pullback }),
        1 => Just(Op::Attack),
        1 => Just(Op::TopUp),
        1 => (1u64..40).prop_map(Op::Slots),
        1 => Just(Op::Record),
        1 => (1u16..10_000).prop_map(Op::Partial),
    ]
}

struct World {
    h: Harness,
    owner: Owner,
    attacker: Owner,
    cranks: [Keypair; 2],
    keys: PolicyKeys,
    price: u64,
    last_status: u8,
    last_step: u64,
}

impl World {
    fn new() -> Self {
        let mut h = Harness::new(MarketConfig::default());
        let owner = h.new_owner(1_000 * USDC);
        let attacker = h.new_owner(0);
        let keys = h.open(&owner, &create_params(1, 100 * USDC, fixture_curve()));
        let cranks = [h.funded_signer(), h.funded_signer()];
        Self {
            h,
            owner,
            attacker,
            cranks,
            keys,
            price: ticks(100.0),
            last_status: PolicyStatus::Active as u8,
            last_step: 1,
        }
    }

    fn apply(&mut self, op: &Op) {
        let keys = self.keys;
        match *op {
            Op::Price(usd) => {
                self.h.advance_slots(1);
                self.price = ticks(usd);
                self.h.set_price(self.price);
            }
            Op::Rebalance(i) => {
                let crank = self.cranks[i].insecure_clone();
                let vault = self.h.lamports(&keys.tip_vault);
                if let Ok(meta) = self.h.rebalance(&crank, &keys) {
                    let event = step_events(&meta)[0];
                    // A tip is paid exactly when an order was placed.
                    let resized = event.base_lots_after != event.base_lots_before
                        || event.action == StepAction::FloorHit as u8
                            && event.base_lots_before != 0;
                    assert_eq!(
                        event.tip_paid > 0,
                        resized && vault > event.tip_paid,
                        "{event:?}"
                    );
                    // Only a mark changes the position (D-051): a resize that
                    // is not a close past a trigger comes with a new multiplier.
                    // (A close past the stop or the take-profit can fill in
                    // parts, each recorded at the same multiplier.)
                    let closed = event.action == StepAction::FloorHit as u8
                        || event.action == StepAction::TakeProfitHit as u8
                        || event.price <= ticks(90.0)
                        || event.price >= ticks(110.0);
                    if event.base_lots_after != event.base_lots_before && !closed {
                        assert_ne!(event.multiplier_before, event.multiplier_after, "{event:?}");
                    }
                }
            }
            Op::Trigger => {
                let keeper = self.cranks[0].insecure_clone();
                let _ = self
                    .h
                    .send(&[self.h.trigger_ix(&keeper.pubkey(), &keys)], &[&keeper]);
            }
            Op::Edit { pullback } => {
                let mut curve = fixture_curve();
                if pullback {
                    curve.pullback = Some(common::pullback(1.0, 500));
                }
                let ix = self.h.update_curve_ix(
                    &self.owner.pubkey(),
                    &keys,
                    &UpdateCurveParams {
                        curve,
                        max_slippage_bps: 100,
                        tip_lamports: 5_000,
                        venue: VenueParams::default(),
                    },
                );
                let owner = self.owner.keypair.insecure_clone();
                let _ = self.h.send(&[ix], &[&owner]);
            }
            Op::Attack => {
                let attacker = self.attacker.keypair.insecure_clone();
                let a = attacker.pubkey();
                let close = self.h.close_policy_ix(&a, &keys, &self.attacker.usdc, 100);
                assert!(self.h.send(&[close], &[&attacker]).is_err());
                let tips = self.h.withdraw_tips_ix(&a, &keys);
                assert!(self.h.send(&[tips], &[&attacker]).is_err());
                let edit = self.h.update_curve_ix(
                    &a,
                    &keys,
                    &UpdateCurveParams {
                        curve: fixture_curve(),
                        max_slippage_bps: 100,
                        tip_lamports: 0,
                        venue: VenueParams::default(),
                    },
                );
                assert!(self.h.send(&[edit], &[&attacker]).is_err());
            }
            Op::TopUp => {
                let funder = self.cranks[1].insecure_clone();
                let ix = self.h.top_up_tips_ix(&funder.pubkey(), &keys, 1_000_000);
                let _ = self.h.send(&[ix], &[&funder]);
            }
            Op::Slots(n) => self.h.advance_slots(n),
            Op::Partial(share) => {
                let owner = self.owner.keypair.insecure_clone();
                let before = self.h.token_balance(&self.owner.usdc);
                let ix = self
                    .h
                    .partial_close_ix(&owner.pubkey(), &keys, &self.owner.usdc, share);
                if let Ok(meta) = self.h.send(&[ix], &[&owner]) {
                    // Exactly what the receipt says reached the owner.
                    let event = step_events(&meta)[0];
                    let got = self.h.token_balance(&self.owner.usdc) - before;
                    assert_eq!(got as i64, event.equity, "{event:?}");
                    assert!(
                        event.base_lots_after.unsigned_abs()
                            < event.base_lots_before.unsigned_abs()
                    );
                }
            }
            Op::Record => {
                // Never trades, pays or changes the multiplier on record.
                let attacker = self.attacker.keypair.insecure_clone();
                let before = self.h.policy(&keys.policy);
                let vault = self.h.lamports(&keys.tip_vault);
                let lots = self.h.stub_trader(&keys.trader).base_lots;
                let ix = self.h.record_ix(&attacker.pubkey(), &keys);
                if let Ok(meta) = self.h.send(&[ix], &[&attacker]) {
                    assert_eq!(step_events(&meta)[0].tip_paid, 0);
                }
                let after = self.h.policy(&keys.policy);
                assert_eq!(after.effective_multiplier, before.effective_multiplier);
                // The recorded size only catches up with a venue the native
                // floor already closed.
                assert_eq!(self.h.stub_trader(&keys.trader).base_lots, lots);
                assert!(
                    after.position_base_lots == before.position_base_lots
                        || after.position_base_lots == lots && lots == 0,
                    "record-only changed the position"
                );
                assert_eq!(self.h.lamports(&keys.tip_vault), vault);
            }
        }
        self.check();
    }

    fn check(&mut self) {
        let policy = self.h.policy(&self.keys.policy);
        let trader = self.h.stub_trader(&self.keys.trader);
        assert_eq!(
            self.h.token_balance(&self.attacker.usdc),
            0,
            "attacker gained"
        );
        assert!(policy.status >= self.last_status, "status went backwards");
        assert!(
            policy.step_counter >= self.last_step,
            "step counter went backwards"
        );
        self.last_status = policy.status;
        self.last_step = policy.step_counter;
        assert!((100..=2_000).contains(&policy.effective_multiplier));
        if policy.status() == Some(PolicyStatus::Active) && trader.triggered == 0 {
            assert_eq!(
                policy.position_base_lots, trader.base_lots,
                "recorded position"
            );
            if trader.base_lots != 0 {
                assert_eq!(trader.floor_active, 1, "floor missing");
                assert_eq!(
                    trader.floor_size_lots,
                    trader.base_lots.unsigned_abs(),
                    "floor size"
                );
                assert_eq!(trader.stop_price, policy.stop_price, "floor price");
            }
        }
    }

    /// The owner closes (again, if a first close left collateral behind) and
    /// gets exactly what the close reports, then their tips.
    fn close(&mut self) {
        let keys = self.keys;
        let owner = self.owner.keypair.insecure_clone();
        self.h.advance_slots(1);
        self.h.set_price(self.price);
        let before = self.h.token_balance(&self.owner.usdc);
        let ix = self
            .h
            .close_policy_ix(&owner.pubkey(), &keys, &self.owner.usdc, 1_000);
        let meta = expect_ok(self.h.send(&[ix], &[&owner]));
        let event = step_events(&meta)[0];
        let returned = self.h.token_balance(&self.owner.usdc) - before;
        assert_eq!(returned as i64, event.equity.max(0), "{event:?}");
        assert_eq!(
            self.h.policy(&keys.policy).status(),
            Some(PolicyStatus::Closed)
        );
        let trader = self.h.stub_trader(&keys.trader);
        assert_eq!(trader.base_lots, 0);
        assert_eq!(trader.collateral, 0);

        let ix = self.h.withdraw_tips_ix(&owner.pubkey(), &keys);
        expect_ok(self.h.send(&[ix], &[&owner]));
        assert_eq!(self.h.lamports(&keys.tip_vault), 0);
        assert_eq!(self.h.token_balance(&self.attacker.usdc), 0);
    }
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: std::env::var("PROPTEST_CASES").ok().and_then(|c| c.parse().ok()).unwrap_or(48),
        ..ProptestConfig::default()
    })]

    #[test]
    fn any_sequence_keeps_the_invariants_and_the_owner_can_always_close(
        ops in proptest::collection::vec(op(), 1..40)
    ) {
        let mut world = World::new();
        for op in &ops {
            world.apply(op);
        }
        world.close();
    }
}
