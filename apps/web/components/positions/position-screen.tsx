"use client";

import { address as toAddress, type Address } from "@solana/kit";
import { PolicyStatus, StepAction, policyState } from "@ramphub-perp/sdk";
import { ArrowLeft, Coins, Pencil, X } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";

import type { PolicyDetail } from "@/lib/policies";
import { toast } from "sonner";

import {
  closeInstructions,
  partialCloseInstructions,
  topUpTipsInstructions,
  updateCurveInstructions,
  withdrawTipsInstructions,
} from "@/lib/actions";
import { TIMEFRAMES } from "@/lib/candles";
import { formatAssetAmount, formatLeverage, formatPrice, formatUsd } from "@/lib/format";
import {
  fundingPerDayUsd,
  liquidationUsd,
  markUsd,
  nextMarks,
  normalPerpNow,
  tipStepsLeft,
} from "@/lib/insights";
import { usePriceHistory } from "@/lib/history";
import {
  formatTicks,
  lotsToUnits,
  markPriceUsd,
  priceDecimals,
  quoteToUsd,
  ticksToUsd,
  type Market,
} from "@/lib/market";
import { curveOverlay } from "@/lib/overlay";
import { livePosition, zoneLabel } from "@/lib/position";
import { savingsReport } from "@/lib/report";
import { TxError } from "@/lib/send";

import { useSession, useVenue } from "../providers";
import { CurveEditor } from "../trade/curve-editor";
import { useAction } from "../use-action";
import { Button } from "../ui/button";
import { CandleChart, type ChartMarker } from "../terminal/candle-chart";
import { useCandles } from "../terminal/use-candles";
import { useFundingRate } from "../terminal/use-market-data";
import { MarketIcon } from "../trade/market-picker";
import { cn, focusRing } from "../ui/cn";
import { Dialog, DialogContent } from "../ui/dialog";
import { Info } from "../ui/info";
import { Badge, Skeleton } from "../ui/misc";
import { Tabs } from "../ui/tabs";
import { SavingsReport } from "./savings-report";
import { ShareButton, type ShareResult } from "./share-card";
import { describeStep, Timeline } from "./timeline";
import { usePosition, type VenueState } from "./use-position";
import { useTipVault } from "./use-tip-vault";

const STATUS: Record<PolicyStatus, { label: string; tone: "gain" | "floor" | "neutral" }> = {
  [PolicyStatus.Active]: { label: "Open", tone: "gain" },
  [PolicyStatus.Closing]: { label: "Closed by the exchange", tone: "floor" },
  [PolicyStatus.Closed]: { label: "Closed", tone: "neutral" },
  [PolicyStatus.Pending]: { label: "Waiting for price", tone: "neutral" },
};

const MARKER_TONE: Partial<Record<StepAction, ChartMarker["tone"]>> = {
  [StepAction.StepDown]: "protect",
  [StepAction.PullbackCap]: "protect",
  [StepAction.StepUp]: "boost",
  [StepAction.PullbackRelease]: "boost",
  [StepAction.FloorHit]: "floor",
  [StepAction.TakeProfitHit]: "floor",
};

/** The trade terminal's grid: a bar, the chart and a panel under it, a side panel. */
const GRID =
  "grid gap-px bg-border lg:h-[calc(100dvh-3rem)] lg:grid-cols-[minmax(0,1fr)_340px] lg:grid-rows-[auto_minmax(0,1fr)_240px]";

function BarStat({
  label,
  info,
  sub,
  testId,
  valueClassName,
  children,
}: {
  label: string;
  info?: string;
  sub?: React.ReactNode;
  testId?: string;
  valueClassName?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-0.5" data-testid={testId}>
      <dt className="flex items-center gap-1 text-[11px] leading-tight text-muted-foreground">
        {label}
        {info && <Info label={label}>{info}</Info>}
      </dt>
      <dd
        className={cn(
          "truncate font-mono text-[14px] font-semibold leading-tight tabular-nums",
          valueClassName,
        )}
      >
        {children}
      </dd>
      {sub && <dd className="text-[11px] leading-tight text-muted-foreground">{sub}</dd>}
    </div>
  );
}

function PanelRow({
  label,
  info,
  children,
}: {
  label: string;
  info?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="flex items-center gap-1 text-[11px] text-muted-foreground">
        {label}
        {info && <Info label={label}>{info}</Info>}
      </dt>
      <dd>{children}</dd>
    </div>
  );
}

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
      <div className={GRID} aria-busy="true">
        <div className="bg-card p-3 lg:col-start-1">
          <Skeleton className="h-10" />
          {data.error && (
            <p role="alert" className="mt-2 text-sm text-destructive">
              Couldn't load this trade: {data.error}
            </p>
          )}
        </div>
        <Skeleton className="h-72 rounded-none lg:col-start-1 lg:h-auto" />
        <Skeleton className="h-40 rounded-none lg:col-start-1 lg:h-auto" />
        <Skeleton className="h-80 rounded-none lg:col-start-2 lg:row-span-3 lg:row-start-1 lg:h-auto" />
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
  const fundingRate = useFundingRate(market);
  const [closeOpen, setCloseOpen] = useState(false);
  const [editorKey, setEditorKey] = useState(0);
  const [topUpOpen, setTopUpOpen] = useState(false);
  const [collecting, setCollecting] = useState(false);
  const [tab, setTab] = useState<"steps" | "report">("report");
  const [timeframe, setTimeframe] = useState<number>(60);
  const candles = useCandles(market.symbol, timeframe);
  const ref = { address, policy, market };
  const open = policy.status === PolicyStatus.Active;
  const waiting = policy.status === PolicyStatus.Pending;
  const side = policy.side === 0 ? "Long" : "Short";
  const [closeShare, setCloseShare] = useState(100);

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
      pending: closedBySomething
        ? "Withdrawing your money"
        : waiting
          ? "Cancelling your limit"
          : "Closing your position",
      success: closedBySomething
        ? "Withdrawn to your wallet"
        : waiting
          ? "Limit cancelled, money returned"
          : "Position closed",
      failure: waiting ? "Couldn't cancel" : "Couldn't close",
    });
    if (sent) {
      setCloseOpen(false);
      onChanged();
    }
  };

  // Take part of the trade out: that share sold and withdrawn (D-053).
  const closePart = async () => {
    const sent = await run(
      () => partialCloseInstructions(ref, venue!.collateral, closeShare * 100),
      {
        pending: `Taking out ${closeShare}%`,
        success: `${closeShare}% back in your wallet`,
        failure: "Couldn't take it out",
      },
    );
    if (sent) {
      setCloseOpen(false);
      setCloseShare(100);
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
        ? // One conditional order on 100% of the position: it covers whatever
          // the child trader holds when it fires.
          `Stop order at ${formatTicks(policy.stopPrice, market)} for all ${formatAssetAmount(lotsToUnits(account.baseLots < 0n ? -account.baseLots : account.baseLots, market), market.symbol, markPriceUsd(market))}`
        : open
          ? "Stop order not found"
          : "No stop order (position closed)";

  const overlay = live.params
    ? curveOverlay(live.params, market, open ? market.markPriceTicks : null, { entry: true })
    : { lines: [], bands: [] };
  const chartMarkers: ChartMarker[] = steps
    .filter((s) => MARKER_TONE[s.action] && (s.blockTime ?? s.timestamp))
    .map((s) => ({
      time: Number(s.blockTime ?? s.timestamp),
      tone: MARKER_TONE[s.action]!,
      text: describeStep(s, market).title,
      above: MARKER_TONE[s.action] === "protect" || MARKER_TONE[s.action] === "floor",
    }));
  const worstCase = open && live.worstCaseUsd !== null ? `≈ ${formatUsd(live.worstCaseUsd)}` : "--";

  // What traders expect next to a position, and what the curve does next.
  const priceUsd = markPriceUsd(market);
  const liquidation = open
    ? liquidationUsd(live.side, live.notionalUsd, live.equityUsd, priceUsd, market)
    : null;
  const next =
    open && live.curve
      ? nextMarks(
          live.curve,
          policyState(policy),
          market.markPriceTicks,
          Math.min(market.maxLeverage * 100, policy.maxMultiplier),
        )
      : { adverse: null, favourable: null };
  const openedAt = Number(policy.createdAt);
  const observedUsd = [
    ...history.filter((h) => h.t >= openedAt * 1000).map((h) => h.usd),
    ...candles.filter((c) => c.time >= openedAt).flatMap((c) => [c.low, c.high]),
  ];
  const normal = open
    ? normalPerpNow({
        side: live.side,
        depositedUsd: quoteToUsd(policy.collateralDeposited),
        entryUsd: ticksToUsd(policy.entryPrice, market),
        startLeverage: policy.startMultiplier,
        priceUsd,
        observedUsd,
        market,
      })
    : null;
  const edgeUsd = normal ? live.equityUsd - normal.equityUsd : null;
  // The same normal trade if price went to the stop from here: the
  // comparison that shows what the protection is worth.
  const stopUsd = ticksToUsd(policy.stopPrice, market);
  const normalAtStop = open
    ? normalPerpNow({
        side: live.side,
        depositedUsd: quoteToUsd(policy.collateralDeposited),
        entryUsd: ticksToUsd(policy.entryPrice, market),
        startLeverage: policy.startMultiplier,
        priceUsd: stopUsd,
        observedUsd: [...observedUsd, stopUsd],
        market,
      })
    : null;
  const funding =
    fundingRate === null ? null : fundingPerDayUsd(live.side, live.notionalUsd, fundingRate);
  const stepsLeft = tipVault === null ? null : tipStepsLeft(BigInt(tipVault), policy.tipLamports);
  const resizes = steps.filter(
    (s) =>
      s.action === StepAction.StepDown ||
      s.action === StepAction.StepUp ||
      s.action === StepAction.PullbackCap ||
      s.action === StepAction.PullbackRelease,
  ).length;
  const share: ShareResult | null =
    open && normal
      ? {
          side,
          symbol: market.symbol,
          startLeverage: policy.startMultiplier,
          protectedUsd: live.equityUsd,
          normalUsd: normal.equityUsd,
          normalLiquidated: normal.liquidated,
          depositedUsd: quoteToUsd(policy.collateralDeposited),
          steps: resizes,
          closed: false,
        }
      : report
        ? {
            side,
            symbol: market.symbol,
            startLeverage: policy.startMultiplier,
            protectedUsd: report.returnedUsd,
            normalUsd: report.normalUsd,
            normalLiquidated: report.normalLiquidated,
            depositedUsd: report.depositedUsd,
            steps: resizes,
            closed: true,
          }
        : null;
  const falls = live.side === "long" ? "falls" : "rises";
  const rises = live.side === "long" ? "rises" : "falls";

  return (
    <div className={GRID}>
      {/* Above the fold on every screen: money, leverage, zone, worst case. */}
      <div className="flex min-w-0 flex-col gap-2 border-b border-border bg-card px-2 py-2 md:px-3 lg:col-start-1 lg:row-start-1 lg:flex-row lg:items-center lg:gap-6 lg:py-0">
        <div className="flex min-h-10 shrink-0 items-center gap-2">
          <Link
            href="/positions"
            aria-label="All positions"
            className={cn(
              "inline-flex h-9 w-9 items-center justify-center rounded-md hover:bg-accent",
              focusRing,
            )}
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
          </Link>
          <MarketIcon market={market} />
          <h1 className="text-[15px] font-semibold">
            {side} {market.symbol}
          </h1>
          <Badge tone={STATUS[policy.status].tone}>{STATUS[policy.status].label}</Badge>
          <span className="ml-auto font-mono text-[15px] font-semibold tabular-nums lg:ml-2">
            {formatPrice(markPriceUsd(market))}
          </span>
        </div>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 px-1 sm:grid-cols-4 lg:flex lg:gap-6 lg:px-0">
          <BarStat
            testId="your-money"
            label="Your money"
            info="Collateral plus open profit or loss, on the exchange right now."
            sub={
              open ? (
                <span className={live.pnlUsd >= 0 ? "text-gain" : "text-loss"}>
                  {formatUsd(live.pnlUsd, { sign: "always" })}
                </span>
              ) : (
                "returned"
              )
            }
          >
            {open ? formatUsd(live.equityUsd) : formatUsd(quoteToUsd(returned))}
          </BarStat>
          {open && normal && edgeUsd !== null && (
            <BarStat
              testId="vs-normal"
              label="vs a normal trade"
              info="Your money minus what a normal trade (same time, price, money and leverage, but leverage never changes) would hold now. Each step costs a small trading fee, so right after a step down you can be a few cents behind; you pull ahead if the price keeps going against you."
              sub={
                normal.liquidated ? "normal: liquidated" : `normal: ${formatUsd(normal.equityUsd)}`
              }
              valueClassName={
                edgeUsd >= 0
                  ? "text-gain"
                  : // A few cents behind right after a step is its fee, not a loss to flag.
                    -edgeUsd < quoteToUsd(policy.collateralDeposited) * 0.005
                    ? "text-muted-foreground"
                    : "text-loss"
              }
            >
              {formatUsd(edgeUsd, { sign: "always" })}
            </BarStat>
          )}
          <BarStat
            label="Leverage now"
            info={`Position size divided by your money. It was set to ${formatLeverage(policy.effectiveMultiplier)} at your last level and changes again only at your next one; in between it drifts a little with the price.`}
            sub={open ? `set ${formatLeverage(live.targetLeverage)}` : undefined}
            testId="leverage-now"
          >
            {open ? formatLeverage(live.leverage) : "--"}
          </BarStat>
          <BarStat
            label="Zone"
            info="Which part of your plan the price is in now, and the leverage for it. Protection zones are below your entry, boost zones above (the other way round for a short)."
            sub={live.pullback && open && policy.pullbackActive ? "Pullback limit on" : undefined}
            testId="current-zone"
            valueClassName={cn(
              "font-sans",
              live.zone?.kind.kind === "down" && "text-protect",
              live.zone?.kind.kind === "up" && "text-boost",
            )}
          >
            {open ? zoneLabel(live.zone) : "--"}
          </BarStat>
          <BarStat
            label="If stop hits"
            info={`What you'd get back if price went straight to your stop-loss (${formatTicks(policy.stopPrice, market)}) from here, stepping down along your plan, after estimated fees. Below it, what a normal trade would keep.${market.venue === "stub" ? " The simulated market has no funding." : " Funding is settled into your money as it accrues."}`}
            sub={
              normalAtStop
                ? normalAtStop.liquidated || normalAtStop.equityUsd <= 0
                  ? "normal: liquidated"
                  : `normal: ${formatUsd(normalAtStop.equityUsd)}`
                : `Stop ${formatTicks(policy.stopPrice, market)}`
            }
            testId="worst-case"
            valueClassName="text-floor"
          >
            {worstCase}
          </BarStat>
        </dl>
      </div>

      <section
        aria-label={`${market.symbol} chart`}
        className="h-[300px] min-h-0 min-w-0 bg-card lg:col-start-1 lg:row-start-2 lg:h-auto"
      >
        <CandleChart
          candles={candles}
          lines={overlay.lines}
          bands={overlay.bands}
          markers={chartMarkers}
          precision={priceDecimals(market)}
          timeframes={TIMEFRAMES}
          timeframe={timeframe}
          onTimeframe={setTimeframe}
          label={`${market.symbol} price with your leverage zones; current zone ${zoneLabel(live.zone)}`}
          className="h-full"
          fitZones
        />
      </section>

      <aside
        aria-label="Manage position"
        className="scroll-thin flex min-w-0 flex-col gap-4 overflow-y-auto bg-card p-3 md:p-4 lg:col-start-2 lg:row-span-3 lg:row-start-1"
      >
        {closedBySomething && isOwner && (
          <div
            role="status"
            className="flex flex-col gap-3 rounded-md border border-floor/40 bg-floor-soft p-3"
          >
            <p className="text-sm">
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

        {waiting && (
          <div
            role="status"
            data-testid="limit-waiting"
            className="flex flex-col gap-3 rounded-md border border-protect/40 bg-protect-soft p-3"
          >
            <p className="text-sm">
              Waiting to open at{" "}
              <span className="font-mono font-semibold tabular-nums">
                {formatTicks(policy.entryPrice, market)}
              </span>{" "}
              (
              {Math.abs(
                ((ticksToUsd(policy.entryPrice, market) - markPriceUsd(market)) /
                  markPriceUsd(market)) *
                  100,
              ).toFixed(1)}
              % away). Your money is in; it opens with your curve once {market.symbol}{" "}
              {policy.side === 0 ? "falls" : "rises"} there.
            </p>
            {isOwner && (
              <Button variant="outline" onClick={close} loading={pending}>
                Cancel limit
              </Button>
            )}
          </div>
        )}

        {isOwner && open && (
          <div className="flex flex-col gap-2">
            <Button
              size="lg"
              variant="danger"
              onClick={() => setCloseOpen(true)}
              disabled={pending}
            >
              <X className="h-4 w-4" aria-hidden />
              Close
            </Button>
            <div className="grid grid-cols-2 gap-2">
              <Button variant="outline" onClick={() => setEditorKey((k) => k + 1)}>
                <Pencil className="h-4 w-4" aria-hidden />
                Edit curve
              </Button>
              <Button variant="outline" onClick={() => setTopUpOpen(true)}>
                <Coins className="h-4 w-4" aria-hidden />
                Top up fees
              </Button>
            </div>
          </div>
        )}

        <dl className="flex flex-col gap-3 text-[13px]">
          <PanelRow
            label="Stop-loss"
            info="An order on the exchange that closes the whole position at your stop price. It's resized with every step, and works even if this app or its bot stops running."
          >
            <span className="font-medium text-floor" data-testid="floor-order">
              {floorText}
            </span>
          </PanelRow>
          {open && (next.adverse || next.favourable) && (
            <PanelRow
              label="Next steps"
              info="The next prices where your leverage changes, from the price now. Between them your position is left as it is."
            >
              <span className="flex flex-col gap-0.5" data-testid="next-steps">
                {next.adverse && (
                  <span className="text-protect">
                    If {market.symbol} {falls} to {formatTicks(next.adverse.price, market)}:{" "}
                    {formatLeverage(next.adverse.multiplier)}
                    <span className="text-muted-foreground">
                      {" "}
                      (
                      {Math.abs(
                        ((markUsd(next.adverse, market) - priceUsd) / priceUsd) * 100,
                      ).toFixed(1)}
                      % away)
                    </span>
                  </span>
                )}
                {next.favourable && (
                  <span className="text-boost">
                    If it {rises} to {formatTicks(next.favourable.price, market)}:{" "}
                    {formatLeverage(next.favourable.multiplier)}
                    <span className="text-muted-foreground">
                      {" "}
                      (
                      {Math.abs(
                        ((markUsd(next.favourable, market) - priceUsd) / priceUsd) * 100,
                      ).toFixed(1)}
                      % away)
                    </span>
                  </span>
                )}
              </span>
            </PanelRow>
          )}
          {open && (
            <PanelRow
              label="Liquidation"
              info="Where the exchange would close the position as it stands now. Your stop sits before it, and every step down moves it further away."
            >
              <span className="font-mono tabular-nums" data-testid="liquidation">
                {liquidation === null ? "None" : `≈ ${formatPrice(liquidation)}`}
              </span>
            </PanelRow>
          )}
          {policy.takeProfitPrice > 0n && (
            <PanelRow label="Take-profit">
              <span className="font-mono tabular-nums">
                {formatTicks(policy.takeProfitPrice, market)}
              </span>
            </PanelRow>
          )}
          {live.pullback && open && (
            <PanelRow
              label="Pullback protection"
              info="After your leverage has stepped up, if the price gives back part of its gain, leverage drops back until the price makes a new best. It keeps a reversal from taking back your gains at high leverage."
            >
              <span data-testid="pullback-status">{live.pullback}</span>
            </PanelRow>
          )}
          <PanelRow label="Position size">
            <span className="font-mono tabular-nums">
              {open
                ? `${formatAssetAmount(lotsToUnits(live.baseLots < 0n ? -live.baseLots : live.baseLots, market), market.symbol, markPriceUsd(market))} · ${formatUsd(live.notionalUsd)}`
                : "--"}
            </span>
          </PanelRow>
          <PanelRow label="Entry">
            <span className="font-mono tabular-nums">{formatTicks(policy.entryPrice, market)}</span>
          </PanelRow>
          {open && (
            <PanelRow
              label="Funding"
              info="At the latest hourly rate, if it stayed the same for a day. It changes every hour and is settled into your money."
            >
              <span className="font-mono tabular-nums">
                {funding === null
                  ? "--"
                  : funding === 0
                    ? "None"
                    : `${funding > 0 ? "pay" : "earn"} ≈ ${formatUsd(Math.abs(funding))}/day`}
              </span>
            </PanelRow>
          )}
          <PanelRow
            label="Automation fees left"
            info={`Each time your leverage steps, a bot sends the transaction and is paid ${(Number(policy.tipLamports) / 1e9).toFixed(6)} SOL from this balance. Your stop-loss works without it. What's left comes back when you close.`}
          >
            <span
              className={cn(
                "font-mono tabular-nums",
                open && stepsLeft !== null && stepsLeft < 5 && "text-floor",
              )}
            >
              {tipVault === null
                ? "--"
                : `${(tipVault / 1e9).toFixed(4)} SOL${open && stepsLeft !== null ? ` · about ${stepsLeft} steps` : ""}`}
            </span>
          </PanelRow>
        </dl>

        {isOwner && policy.status === PolicyStatus.Closed && (
          <div className="flex flex-col gap-2">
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
        {share && <ShareButton result={share} />}
        {!isOwner && wallet && (
          <p className="text-xs text-muted-foreground">You're viewing someone else's trade.</p>
        )}
      </aside>

      <section
        aria-label="Steps and report"
        className="flex min-h-[280px] min-w-0 flex-col bg-card lg:col-start-1 lg:row-start-3 lg:min-h-0"
      >
        <Tabs
          label="Position details"
          value={report && tab === "report" ? "report" : "steps"}
          onChange={setTab}
          items={[
            {
              value: "steps",
              label: (
                <>
                  Steps
                  <span className="rounded bg-muted px-1 font-mono text-[10px] tabular-nums">
                    {steps.length}
                  </span>
                </>
              ),
            },
            ...(report ? [{ value: "report" as const, label: "Savings report" }] : []),
          ]}
          end={
            detail.source === "chain" ? (
              <span className="text-[11px] text-muted-foreground">
                Indexer offline · reading chain
              </span>
            ) : null
          }
        />
        <div role="tabpanel" className="scroll-thin min-h-0 flex-1 overflow-auto">
          {report && tab === "report" ? (
            <SavingsReport report={report} market={market} bare />
          ) : (
            <div className="px-3 py-2 md:px-4">
              <Timeline steps={steps} market={market} />
            </div>
          )}
        </div>
      </section>

      <Dialog open={closeOpen} onOpenChange={setCloseOpen}>
        <DialogContent
          title={`Close your ${side.toLowerCase()} ${market.symbol}?`}
          description="The position is sold at the market, the stop order is cancelled and every dollar goes back to your wallet."
        >
          <div className="flex flex-col gap-4">
            <div
              role="radiogroup"
              aria-label="How much to close"
              className="grid grid-cols-4 gap-2"
            >
              {[25, 50, 75, 100].map((share) => (
                <button
                  key={share}
                  type="button"
                  role="radio"
                  aria-checked={closeShare === share}
                  onClick={() => setCloseShare(share)}
                  className={cn(
                    "h-10 rounded-md border font-mono text-sm tabular-nums",
                    focusRing,
                    closeShare === share
                      ? "border-ring bg-accent font-semibold"
                      : "border-input hover:bg-accent",
                  )}
                >
                  {share === 100 ? "All" : `${share}%`}
                </button>
              ))}
            </div>
            <div className="flex items-baseline justify-between rounded-lg bg-muted p-4">
              <span className="text-sm text-muted-foreground">You get back about</span>
              <span className="font-mono text-2xl font-semibold tabular-nums">
                {formatUsd(
                  ((live.equityUsd - live.notionalUsd * (market.takerFeePpm / 1e6)) * closeShare) /
                    100,
                )}
              </span>
            </div>
            {closeShare < 100 && (
              <p className="text-xs text-muted-foreground">
                The rest keeps running at the same leverage, with your curve and stop.
              </p>
            )}
            {closeShare === 100 ? (
              <Button size="lg" variant="danger" onClick={close} loading={pending}>
                Close and withdraw
              </Button>
            ) : (
              <Button size="lg" variant="danger" onClick={closePart} loading={pending}>
                Take out {closeShare}%
              </Button>
            )}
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
        title="Top up automation fees"
        description="Each step your curve makes pays a small fee to whoever sends it. Whatever is left comes back when you close."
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
