//! The local stand-in for Phoenix's builder onboarding API
//! (`/v1/exchange/build-register-ixs`, documented in the Rise README's
//! "Onboarding Paths"): the same two instructions, built with the Rise
//! builders, in the API's response shape. On mainnet Phoenix's service signs
//! the second with its onboarding key; here the local onboarding key, which
//! the snapshot grants Phoenix's trader-onboarding permission, signs it.

use phoenix_rise::ix::constants::{PHOENIX_PROGRAM_ID, get_permission_address};
use phoenix_rise::ix::onboard_trader_delegated::{
    OnboardTraderDelegatedParams, create_onboard_trader_delegated_ix,
};
use phoenix_rise::ix::register_trader::{RegisterTraderParams, create_register_trader_ix};
use phoenix_rise_litesvm_test::{SdkLocalnetFixture, parse_pubkey, parse_pubkeys};
use serde_json::{Value, json};
use solana_instruction::Instruction;
use solana_pubkey::Pubkey;

/// The cross-margin parent's position limit the API uses by default for
/// builders (the Rise example allows 32 to 128).
pub const DEFAULT_MAX_POSITIONS: u64 = 32;

/// Phoenix trader `[b"trader", authority, [pda_index, subaccount]]`.
pub fn trader_address(authority: &Pubkey, subaccount: u8) -> Pubkey {
    Pubkey::find_program_address(
        &[b"trader", authority.as_ref(), &[0, subaccount]],
        &PHOENIX_PROGRAM_ID,
    )
    .0
}

pub struct OnboardRequest {
    pub trader_authority: Pubkey,
    pub fee_payer: Pubkey,
    pub max_positions: u64,
    /// `false` when the parent trader already exists.
    pub include_register: bool,
}

/// The register and onboard instructions for `request`.
pub fn onboard_instructions(
    fixture: &SdkLocalnetFixture,
    onboarder: Pubkey,
    request: &OnboardRequest,
) -> Result<Vec<Instruction>, String> {
    let trader = trader_address(&request.trader_authority, 0);
    let risk_authority = parse_pubkey(
        &fixture
            .signers
            .iter()
            .find(|s| s.seed == "payer")
            .ok_or("fixture payer missing")?
            .pubkey,
    )
    .map_err(|e| format!("{e:?}"))?;
    // The API passes only the arena headers, as here.
    let header = |list: &[String]| -> Result<Vec<Pubkey>, String> {
        Ok(parse_pubkeys(list).into_iter().take(1).collect())
    };
    let mut out = Vec::new();
    if request.include_register {
        out.push(
            create_register_trader_ix(
                RegisterTraderParams::builder()
                    .payer(request.fee_payer)
                    .trader(request.trader_authority)
                    .trader_account(trader)
                    .max_positions(request.max_positions)
                    .trader_pda_index(0)
                    .subaccount_index(0)
                    .build()
                    .map_err(|e| format!("{e:?}"))?,
            )
            .map_err(|e| format!("{e:?}"))?
            .into(),
        );
    }
    out.push(
        create_onboard_trader_delegated_ix(
            OnboardTraderDelegatedParams::builder()
                .authority(onboarder)
                .permission_account(
                    get_permission_address(&risk_authority, &onboarder)
                        .map_err(|e| format!("{e:?}"))?,
                )
                .trader_account(trader)
                .global_trader_index(header(&fixture.addresses.global_trader_index)?)
                .active_trader_buffer(header(&fixture.addresses.active_trader_buffer)?)
                .build()
                .map_err(|e| format!("{e:?}"))?,
        )
        .map_err(|e| format!("{e:?}"))?
        .into(),
    );
    Ok(out)
}

/// The API's `BuildRegisterIxsResponse` JSON.
pub fn response_json(
    instructions: &[Instruction],
    onboarder: Pubkey,
    request: &OnboardRequest,
) -> Value {
    json!({
        "instructions": instructions.iter().map(|ix| json!({
            "data": ix.data,
            "keys": ix.accounts.iter().map(|a| json!({
                "pubkey": a.pubkey.to_string(),
                "isSigner": a.is_signer,
                "isWritable": a.is_writable,
            })).collect::<Vec<_>>(),
            "programId": ix.program_id.to_string(),
        })).collect::<Vec<_>>(),
        "traderPda": trader_address(&request.trader_authority, 0).to_string(),
        "traderOnboarder": onboarder.to_string(),
        "txFeePayer": request.fee_payer.to_string(),
        "maxPositions": request.max_positions,
        "includeRegisterTrader": request.include_register,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use phoenix_rise_litesvm_test::default_sdk_localnet_fixture;

    /// Phoenix's real response, captured read-only on 2026-10-06.
    const CAPTURED: &str = include_str!("../tests/fixtures/phoenix-build-register.json");

    #[test]
    fn matches_the_phoenix_api_byte_for_byte_except_mainnet_addresses() {
        let captured: Value = serde_json::from_str(CAPTURED).unwrap();
        let api = &captured["response"];
        let request = OnboardRequest {
            trader_authority: captured["request"]["traderAuthority"]
                .as_str()
                .unwrap()
                .parse()
                .unwrap(),
            fee_payer: captured["request"]["txFeePayer"]
                .as_str()
                .unwrap()
                .parse()
                .unwrap(),
            max_positions: 32,
            include_register: true,
        };
        let onboarder: Pubkey = api["traderOnboarder"].as_str().unwrap().parse().unwrap();
        let fixture = default_sdk_localnet_fixture().unwrap();
        let ours = response_json(
            &onboard_instructions(&fixture, onboarder, &request).unwrap(),
            onboarder,
            &request,
        );

        assert_eq!(ours["traderPda"], api["traderPda"]);
        assert_eq!(ours["includeRegisterTrader"], api["includeRegisterTrader"]);
        let (ours, api) = (
            ours["instructions"].as_array().unwrap(),
            api["instructions"].as_array().unwrap(),
        );
        assert_eq!(ours.len(), 2);
        for (o, a) in ours.iter().zip(api) {
            assert_eq!(o["programId"], a["programId"]);
            assert_eq!(o["data"], a["data"], "instruction data");
            let keys = |ix: &Value| -> Vec<(String, bool, bool)> {
                ix["keys"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|k| {
                        (
                            k["pubkey"].as_str().unwrap().to_string(),
                            k["isSigner"].as_bool().unwrap(),
                            k["isWritable"].as_bool().unwrap(),
                        )
                    })
                    .collect()
            };
            let (ok, ak) = (keys(o), keys(a));
            assert_eq!(ok.len(), ak.len(), "account count");
            for (i, (x, y)) in ok.iter().zip(&ak).enumerate() {
                // Same roles everywhere; the same keys except the exchange's
                // own accounts (local fixture versus mainnet).
                assert_eq!((x.1, x.2), (y.1, y.2), "roles of account {i}");
            }
        }
        // Register: identical keys (program, log authority, global config,
        // payer, authority, trader, system program).
        assert_eq!(keys_of(&ours[0]), keys_of(&api[0]));
    }

    fn keys_of(ix: &Value) -> Vec<String> {
        ix["keys"]
            .as_array()
            .unwrap()
            .iter()
            .map(|k| k["pubkey"].as_str().unwrap().to_string())
            .collect()
    }
}
