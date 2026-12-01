/** Venue accounts the crank appends to `rebalance`. */

import type { Address } from "@solana/kit";
import {
  conditionalOrdersAddress,
  splineAddress,
  stubTraderAddress,
  stubTraderBaseLots,
  stubVenue,
  traderBaseLots,
  venueParams,
  venueTail,
  type Config,
  type PhoenixExchangeKeys,
  type PhoenixMarketKeys,
  type Policy,
  type VenueAccounts,
  type VenueTailInput,
} from "@ramphub-perp/sdk";

import type { Chain } from "./chain.js";

export interface VenueBuilder {
  /** Trading-mode venue accounts for `policy`, whose authority PDA is `authority`. */
  trading(policy: Policy, authority: Address, config: Config): Promise<VenueAccounts>;
  /**
   * The venue's signed position in base lots, or `null` if unreadable. Lets
   * the crank see a native floor or take-profit that already closed it.
   */
  position(policy: Policy, authority: Address): Promise<bigint | null>;
}

export class PhoenixVenueBuilder implements VenueBuilder {
  private readonly markets: Map<Address, PhoenixMarketKeys>;

  /** Markets not listed are derived from the orderbook (spline PDA). */
  constructor(
    private readonly chain: Chain,
    private readonly exchange: PhoenixExchangeKeys,
    markets: PhoenixMarketKeys[] = [],
  ) {
    this.markets = new Map(markets.map((m) => [m.orderbook, m]));
  }

  private async market(orderbook: Address): Promise<PhoenixMarketKeys> {
    let market = this.markets.get(orderbook);
    if (!market) {
      market = { symbol: "", orderbook, spline: await splineAddress(orderbook) };
      this.markets.set(orderbook, market);
    }
    return market;
  }

  async position(policy: Policy): Promise<bigint | null> {
    const account = await this.chain.account(policy.childTrader);
    return account ? traderBaseLots(account.data, policy.assetId) : null;
  }

  async trading(policy: Policy, _authority: Address, config: Config): Promise<VenueAccounts> {
    const market = await this.market(policy.market);
    const input: VenueTailInput = {
      funding: false,
      exchange: this.exchange,
      market,
      traders: {
        parentTrader: policy.parentTrader,
        childTrader: policy.childTrader,
        conditionalOrders: await conditionalOrdersAddress(policy.childTrader),
      },
      flight: config.flightEnabled
        ? {
            builderAuthority: config.flightBuilderAuthority,
            builderTraderAccount: config.flightBuilderTraderAccount,
          }
        : null,
    };
    return { params: venueParams(input), tail: await venueTail(input) };
  }
}

/** The simulated venue of the `stub-venue` build (local demos and tests). */
export class StubVenueBuilder implements VenueBuilder {
  constructor(
    private readonly chain: Chain,
    private readonly programId?: Address,
  ) {}

  async position(_policy: Policy, authority: Address): Promise<bigint | null> {
    const trader = await stubTraderAddress(authority, this.programId);
    const account = await this.chain.account(trader);
    return account ? stubTraderBaseLots(account.data) : null;
  }

  trading(policy: Policy, authority: Address): Promise<VenueAccounts> {
    return stubVenue({
      market: policy.market,
      authority,
      ...(this.programId ? { programId: this.programId } : {}),
    });
  }
}
