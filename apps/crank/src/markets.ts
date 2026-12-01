/** Mark prices for the markets the crank watches. */

import type { Address } from "@solana/kit";
import {
  PAM_ENTRY_LEN,
  decodePerpMarketEntry,
  decodeStubMarket,
  marketView,
  perpMarketEntryOffset,
  perpMarketSlots,
  type MarketView,
} from "@ramphub-perp/sdk";

import type { Chain } from "./chain.js";

export interface MarketSource {
  /** Current views for `markets` (Phoenix orderbooks or stub markets). */
  views(markets: Address[]): Promise<Map<Address, MarketView>>;
}

/**
 * Phoenix: the full perp asset map (about 1.6 MB) is read once to locate each
 * market's slot; afterwards only the 1,584-byte entries in use are fetched.
 */
export class PhoenixMarketSource implements MarketSource {
  private readonly slots = new Map<Address, number>();

  constructor(
    private readonly chain: Chain,
    private readonly perpAssetMap: Address,
  ) {}

  private async locate(markets: Address[]): Promise<void> {
    if (markets.every((m) => this.slots.has(m))) return;
    const account = await this.chain.account(this.perpAssetMap);
    if (!account) throw new Error("perp asset map not found");
    for (const { slot, market } of perpMarketSlots(account.data)) {
      this.slots.set(market.marketAccount, slot);
    }
  }

  async views(markets: Address[]): Promise<Map<Address, MarketView>> {
    await this.locate(markets);
    const out = new Map<Address, MarketView>();
    await Promise.all(
      markets.map(async (market) => {
        const slot = this.slots.get(market);
        if (slot === undefined) return;
        const entry = await this.chain.accountSlice(
          this.perpAssetMap,
          perpMarketEntryOffset(slot),
          PAM_ENTRY_LEN,
        );
        const decoded = entry && decodePerpMarketEntry(entry);
        // A slot can be reused after a tombstone: re-locate next time.
        if (!decoded || decoded.marketAccount !== market) {
          this.slots.delete(market);
          return;
        }
        out.set(market, marketView(decoded));
      }),
    );
    return out;
  }
}

/** The simulated venue keeps its mark price in the stub market account. */
export class StubMarketSource implements MarketSource {
  constructor(private readonly chain: Chain) {}

  async views(markets: Address[]): Promise<Map<Address, MarketView>> {
    const out = new Map<Address, MarketView>();
    await Promise.all(
      markets.map(async (market) => {
        const account = await this.chain.account(market);
        if (!account) return;
        const stub = decodeStubMarket(account.data);
        out.set(market, {
          markPrice: stub.markPrice,
          priceSlot: stub.priceSlot,
          maxMultiplier: stub.maxMultiplier,
        });
      }),
    );
    return out;
  }
}
