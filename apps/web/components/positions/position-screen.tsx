"use client";

import { address as toAddress, type Address } from "@solana/kit";
import { PolicyStatus, StepAction } from "@ramphub-perp/sdk";
import { zones } from "@ramphub-perp/curve-math";
import { ArrowLeft, Coins, Pencil, X } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";

import type { PolicyDetail } from "@/lib/policies";
import { toast } from "sonner";

import {
  closeInstructions,
  topUpTipsInstructions,
  updateCurveInstructions,
  withdrawTipsInstructions,
} from "@/lib/actions";
import { formatAssetAmount, formatLeverage, formatUsd } from "@/lib/format";
import { usePriceHistory } from "@/lib/history";
import {
  formatTicks,
  lotsToUnits,
  markPriceUsd,
  quoteToUsd,
  ticksToUsd,
  type Market,
} from "@/lib/market";
import { livePosition, zoneLabel } from "@/lib/position";
import { savingsReport } from "@/lib/report";
import { TxError } from "@/lib/send";

import { zoneKey } from "../charts/curve-chart";
import { PriceChart, type Band, type Marker, type PriceLine } from "../charts/price-chart";
import { useSession, useVenue } from "../providers";
import { CurveEditor } from "../trade/curve-editor";
import { useAction } from "../use-action";
import { Button } from "../ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { cn } from "../ui/cn";
import { Dialog, DialogContent } from "../ui/dialog";
import { Info } from "../ui/info";
import { Badge, Skeleton, Stat } from "../ui/misc";
import { SavingsReport } from "./savings-report";
import { Timeline } from "./timeline";
import { usePosition, type VenueState } from "./use-position";
import { useTipVault } from "./use-tip-vault";

const STATUS: Record<PolicyStatus, { label: string; tone: "gain" | "floor" | "neutral" }> = {
  [PolicyStatus.Active]: { label: "Open", tone: "gain" },
  [PolicyStatus.Closing]: { label: "Closed by the exchange", tone: "floor" },
  [PolicyStatus.Closed]: { label: "Closed", tone: "neutral" },
};

const MARKER_TONE: Partial<Record<StepAction, Marker["tone"]>> = {
  [StepAction.StepDown]: "protect",
  [StepAction.PullbackCap]: "protect",
  [StepAction.StepUp]: "boost",
  [StepAction.PullbackRelease]: "boost",
  [StepAction.FloorHit]: "floor",
  [StepAction.TakeProfitHit]: "floor",
};

export function PositionScreen({ address }: { address: string }) {
  const policyAddress = useMemo(() => {
    try {
      return toAddress(address);
    } catch {
      return null;
    }
  }, [address]);
  if (!policyAddress) return <NotFound />;
  return <Position address={policyAddress} />;
}

function NotFound() {
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-3 py-16 text-center">
      <p className="text-lg font-semibold">This trade doesn't exist</p>
      <p className="text-sm text-muted-foreground">
        Check the link, or find your trades on the positions page.
      </p>
      <Link
        href="/positions"
        className="text-sm font-medium text-protect underline-offset-4 hover:underline"
      >
        Your positions
      </Link>
    </div>
  );
}

function Position({ address }: { address: Address }) {
  const { venue, refresh: refreshVenue } = useVenue();
  const { address: wallet } = useSession();
  const data = usePosition(address, venue?.markets);

  if (data.notFound) return <NotFound />;
  const { detail, market, venue: account } = data;
  if (!detail || !market || !account) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-24" />
        <div className="grid gap-4 lg:grid-cols-[1fr_22rem]">
          <Skeleton className="h-80" />
          <Skeleton className="h-80" />
        </div>
        {data.error && (
          <p className="text-sm text-destructive">Couldn't load this trade: {data.error}</p>
        )}
      </div>
    );
  }
  // The market's live price comes from the venue poll, not the slower policy poll.
  const liveMarket = venue?.markets.find((m) => m.address === market.address) ?? market;
  return (
    <PositionBody
      address={address}
      market={liveMarket}
      detail={detail}
      account={account}
      isOwner={wallet === detail.policy.owner}
      onChanged={() => {
        data.refresh();
        refreshVenue();
      }}
    />
  );
}

function PositionBody({
  address,
  market,
  detail,
  account,
  isOwner,
  onChanged,
}: {
  address: Address;
  market: Market;
  detail: PolicyDetail;
  account: VenueState;
  isOwner: boolean;
  onChanged: () => void;
}) {
  const { venue } = useVenue();
  const { address: wallet } = useSession();
  const { run, pending } = useAction();
  const history = usePriceHistory(market.symbol);
  const { policy, steps } = detail;
  const live = livePosition(policy, market, account);
  const tipVault = useTipVault(address);
  const [closeOpen, setCloseOpen] = useState(false);
  const [editorKey, setEditorKey] = useState(0);
  const [topUpOpen, setTopUpOpen] = useState(false);
  const [collecting, setCollecting] = useState(false);
  const ref = { address, policy, market };
  const open = policy.status === PolicyStatus.Active;
  const side = policy.side === 0 ? "Long" : "Short";

  // Chart: price history with the curve's zones and the steps.
  const bands: Band[] = live.curve
    ? zones(live.curve).map((zone) => ({
        low: zone.low === 0n ? 0 : ticksToUsd(zone.low, market),
        high:
          zone.high > BigInt(Number.MAX_SAFE_INTEGER) ? Infinity : ticksToUsd(zone.high, market),
        tone: zone.kind.kind === "down" ? "protect" : zone.kind.kind === "up" ? "boost" : "start",
        label: formatLeverage(zone.multiplier),
        active: open && live.zone !== null && zoneKey(zone) === zoneKey(live.zone),
      }))
    : [];
  const lines: PriceLine[] = [
    { usd: ticksToUsd(policy.stopPrice, market), kind: "stop", label: "Stop" },
    ...(policy.takeProfitPrice
      ? [
          {
            usd: ticksToUsd(policy.takeProfitPrice, market),
            kind: "takeProfit" as const,
            label: "Take-profit",
          },
        ]
      : []),
    { usd: ticksToUsd(policy.entryPrice, market), kind: "entry", label: "Entry" },
  ];
  const markers: Marker[] = steps
    .filter((s) => MARKER_TONE[s.action] && (s.blockTime ?? s.timestamp))
    .map((s) => ({
      t: Number(s.blockTime ?? s.timestamp) * 1000,
      usd: ticksToUsd(s.price, market),
      tone: MARKER_TONE[s.action]!,
      label: `${StepAction[s.action]} at ${formatTicks(s.price, market)}`,
    }));
  // Before any live prices arrive, anchor the line at the latest step.
  const points = history.length
    ? history
    : [{ t: markers.at(-1)?.t ?? 0, usd: markPriceUsd(market) }];

  const report = !open
    ? savingsReport(
        policy,
        steps,
        market,
        history.map((h) => BigInt(Math.round(h.usd / ticksToUsd(1n, market)))),
      )
    : null;
  const returned = steps
    .filter((s) => s.action === StepAction.Close || s.action === StepAction.Withdraw)
    .reduce((sum, s) => sum + s.equity, 0n);
  const closedBySomething = policy.status === PolicyStatus.Closing;

  const close = async () => {
    const sent = await run(() => closeInstructions(ref, venue!.collateral), {
      pending: closedBySomething ? "Withdrawing your money" : "Closing your position",
      success: closedBySomething ? "Withdrawn to your wallet" : "Position closed",
      failure: "Couldn't close",
    });
    if (sent) {
      setCloseOpen(false);
      onChanged();
    }
  };

  const collect = async () => {
    setCollecting(true);
    try {
      const instructions = await closeInstructions(ref, venue!.collateral);
      await run(async () => instructions, {
        pending: "Collecting your money",
        success: "Collected",
        failure: "Nothing to collect yet",
      });
      onChanged();
    } catch (error) {
      if (!(error instanceof TxError)) toast.error((error as Error).message);
    } finally {
      setCollecting(false);
    }
  };

  const floor = account.stub;
  const floorText =
    floor && floor.floorActive
      ? `Stop order for ${formatAssetAmount(lotsToUnits(floor.floorSizeLots, market), market.symbol, markPriceUsd(market))} at ${formatTicks(floor.stopPrice, market)}`
      : market.venue === "phoenix" && open
        ? `Stop order at ${formatTicks(policy.stopPrice, market)} for 100% of the position`
        : open
          ? "Stop order not found"
          : "No stop order (position closed)";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Link
          href="/positions"
          aria-label="All positions"
          className="inline-flex h-10 w-10 items-center justify-center rounded-md hover:bg-accent"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">
          {side} {market.symbol}
        </h1>
        <Badge tone={STATUS[policy.status].tone}>{STATUS[policy.status].label}</Badge>
        <span className="font-mono text-sm tabular-nums text-muted-foreground">
          {formatUsd(markPriceUsd(market))}
        </span>
      </div>

      {/* Above the fold on every screen: money, leverage, zone, worst case. */}
      <Card>
        <CardBody className="grid grid-cols-2 gap-4 pt-4 md:grid-cols-4 md:pt-5">
          <Stat
            label={
              <>
                Your money
                <Info label="Your money">
                  Collateral plus open profit or loss, on the exchange right now.
                </Info>
              </>
            }
            value={open ? formatUsd(live.equityUsd) : formatUsd(quoteToUsd(returned))}
            sub={
              open ? (
                <span className={live.pnlUsd >= 0 ? "text-gain" : "text-loss"}>
                  {formatUsd(live.pnlUsd, { sign: "always" })}
                </span>
              ) : (
                "returned"
              )
            }
          />
          <Stat
            label={
              <>
                Leverage now
                <Info label="Leverage now">
                  Position size divided by your money. The crank keeps it within{" "}
                  {(policy.bandBps / 100).toFixed(0)}% of the curve's{" "}
                  {formatLeverage(policy.effectiveMultiplier)}.
                </Info>
              </>
            }
            value={open ? formatLeverage(live.leverage) : "--"}
            sub={open ? `target ${formatLeverage(live.targetLeverage)}` : undefined}
          />
          <Stat
            label="Zone"
            value={
              <span className="font-sans text-base">{open ? zoneLabel(live.zone) : "--"}</span>
            }
            sub={live.pullback && open ? "Pullback protection on" : undefined}
          />
          <Stat
            label={
              <>
                If your stop hits now
                <Info label="If your stop hits now">
                  What you'd get back if price went straight to your stop from here, stepping down
                  along the curve, after estimated fees.
                  {market.venue === "stub"
                    ? " The simulated market has no funding."
                    : " Funding is settled into your money as it accrues."}
                </Info>
              </>
            }
            value={open && live.worstCaseUsd !== null ? `≈ ${formatUsd(live.worstCaseUsd)}` : "--"}
            valueClassName="text-floor"
            sub={`Stop ${formatTicks(policy.stopPrice, market)}`}
          />
        </CardBody>
      </Card>

      {closedBySomething && isOwner && (
        <div
          role="status"
          className="flex flex-col gap-3 rounded-lg border border-floor/40 bg-floor-soft p-4 sm:flex-row sm:items-center"
        >
          <p className="flex-1 text-sm">
            {steps.some((s) => s.action === StepAction.TakeProfitHit)
              ? "Your take-profit"
              : "Your stop"}{" "}
            closed this position on the exchange. Withdraw your money to your wallet.
          </p>
          <Button onClick={close} loading={pending}>
            Withdraw {formatUsd(live.equityUsd)}
          </Button>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[1fr_22rem]">
        <Card className="min-w-0 p-4">
          <PriceChart
            points={points}
            bands={bands}
            lines={lines}
            markers={markers}
            height={280}
            label={`${market.symbol} price with your leverage zones; current zone ${zoneLabel(live.zone)}`}
          />
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <span aria-hidden className="h-2.5 w-2.5 rounded-sm bg-protect" /> Protection
            </span>
            <span className="flex items-center gap-1.5">
              <span aria-hidden className="h-2.5 w-2.5 rounded-sm bg-boost" /> Boost
            </span>
            <span className="flex items-center gap-1.5">
              <span aria-hidden className="h-2.5 w-2.5 rounded-sm bg-floor" /> Stop and take-profit
            </span>
          </div>
        </Card>

        <div className="flex flex-col gap-4">
          <Card>
            <CardBody className="flex flex-col gap-3 pt-4">
              <div className="flex flex-col gap-1 text-sm">
                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                  Floor
                  <Info label="Floor">
                    Your stop rests on the exchange as an order for the whole position and is
                    resized with every step, so it holds even if no one rebalances.
                  </Info>
                </span>
                <span className="font-medium text-floor" data-testid="floor-order">
                  {floorText}
                </span>
              </div>
              {live.pullback && open && (
                <div className="flex flex-col gap-1 text-sm">
                  <span className="text-xs text-muted-foreground">Pullback protection</span>
                  <span>{live.pullback}</span>
                </div>
              )}
              <div className="flex flex-col gap-1 text-sm">
                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                  Crank tips
                  <Info label="Crank tips">
                    Paid to whoever rebalances your position,{" "}
                    {(Number(policy.tipLamports) / 1e9).toFixed(6)} SOL per resize. Top it up if it
                    runs low.
                  </Info>
                </span>
                <span className="font-mono tabular-nums">
                  {tipVault === null ? "--" : `${(tipVault / 1e9).toFixed(4)} SOL`}
                </span>
              </div>
              {isOwner && open && (
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <Button variant="danger" onClick={() => setCloseOpen(true)} disabled={pending}>
                    <X className="h-4 w-4" aria-hidden />
                    Close
                  </Button>
                  <Button variant="outline" onClick={() => setEditorKey((k) => k + 1)}>
                    <Pencil className="h-4 w-4" aria-hidden />
                    Edit curve
                  </Button>
                  <Button variant="ghost" className="col-span-2" onClick={() => setTopUpOpen(true)}>
                    <Coins className="h-4 w-4" aria-hidden />
                    Top up tips
                  </Button>
                </div>
              )}
              {isOwner && policy.status === PolicyStatus.Closed && (
                <div className="flex flex-col gap-2 pt-1">
                  <Button variant="outline" onClick={collect} loading={collecting}>
                    Check for money still on the exchange
                  </Button>
                  {tipVault !== null && tipVault > 0 && (
                    <Button
                      variant="ghost"
                      onClick={() =>
                        run(() => withdrawTipsInstructions(ref), {
                          pending: "Reclaiming your tip balance",
                          success: "Tip balance returned",
                          failure: "Couldn't reclaim the tips",
                        }).then(onChanged)
                      }
                    >
                      Reclaim {(tipVault / 1e9).toFixed(4)} SOL of tips
                    </Button>
                  )}
                </div>
              )}
              {!isOwner && wallet && (
                <p className="text-xs text-muted-foreground">
                  You're viewing someone else's trade.
                </p>
              )}
            </CardBody>
          </Card>
        </div>
      </div>

      {report && <SavingsReport report={report} market={market} />}

      <Card>
        <CardHeader>
          <CardTitle>Every step</CardTitle>
          <p className="text-xs text-muted-foreground">
            {detail.source === "indexer"
              ? "From the indexer."
              : "Read straight from the chain (the indexer is unavailable), so this can be slower."}
          </p>
        </CardHeader>
        <CardBody>
          <Timeline steps={steps} market={market} />
        </CardBody>
      </Card>

      <Dialog open={closeOpen} onOpenChange={setCloseOpen}>
        <DialogContent
          title={`Close your ${side.toLowerCase()} ${market.symbol}?`}
          description="The position is sold at the market, the stop order is cancelled and every dollar goes back to your wallet."
        >
          <div className="flex flex-col gap-4">
            <div className="flex items-baseline justify-between rounded-lg bg-muted p-4">
              <span className="text-sm text-muted-foreground">You get back about</span>
              <span className="font-mono text-2xl font-semibold tabular-nums">
                {formatUsd(live.equityUsd - live.notionalUsd * (market.takerFeePpm / 1e6))}
              </span>
            </div>
            <Button size="lg" variant="danger" onClick={close} loading={pending}>
              Close and withdraw
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {editorKey > 0 && live.params && (
        <CurveEditor
          key={editorKey}
          open
          onOpenChange={(o) => !o && setEditorKey(0)}
          draft={{
            symbol: market.symbol,
            side: live.side,
            amount: live.equityUsd.toFixed(2),
            leverage: policy.startMultiplier,
            stop: ticksToUsd(policy.stopPrice, market).toString(),
            takeProfit: policy.takeProfitPrice
              ? ticksToUsd(policy.takeProfitPrice, market).toString()
              : "",
            style: "custom",
            custom: live.params,
          }}
          market={market}
          initial={{ ...live.params, entryPrice: market.markPriceTicks }}
          onApply={(params) =>
            run(() => updateCurveInstructions(ref, { ...params, entryPrice: policy.entryPrice }), {
              pending: "Saving your curve",
              success: "Curve updated",
              failure: "Couldn't update the curve",
            }).then(onChanged)
          }
        />
      )}

      <TopUpDialog
        open={topUpOpen}
        onOpenChange={setTopUpOpen}
        busy={pending}
        onTopUp={(lamports) =>
          run(() => topUpTipsInstructions(ref, wallet!, lamports), {
            pending: "Adding to your tip balance",
            success: "Tips topped up",
            failure: "Couldn't top up",
          }).then((sent) => {
            if (sent) setTopUpOpen(false);
            onChanged();
          })
        }
      />
    </div>
  );
}

function TopUpDialog({
  open,
  onOpenChange,
  busy,
  onTopUp,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  onTopUp: (lamports: bigint) => void;
}) {
  const options = [0.001, 0.005, 0.01];
  const [choice, setChoice] = useState(0.005);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Top up crank tips"
        description="Tips pay whoever rebalances your position. Whatever is left comes back when you close."
      >
        <div className="flex flex-col gap-4">
          <div role="radiogroup" aria-label="Amount" className="grid grid-cols-3 gap-2">
            {options.map((sol) => (
              <button
                key={sol}
                type="button"
                role="radio"
                aria-checked={choice === sol}
                onClick={() => setChoice(sol)}
                className={cn(
                  "h-12 rounded-md border font-mono text-sm tabular-nums",
                  choice === sol
                    ? "border-ring bg-accent font-semibold"
                    : "border-input hover:bg-accent",
                )}
              >
                {sol} SOL
              </button>
            ))}
          </div>
          <Button
            size="lg"
            loading={busy}
            onClick={() => onTopUp(BigInt(Math.round(choice * 1e9)))}
          >
            Add {choice} SOL
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
