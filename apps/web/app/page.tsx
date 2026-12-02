import { ArrowRight, Layers, ShieldCheck, SlidersHorizontal } from "lucide-react";
import Link from "next/link";

import { DemoPlayer } from "@/components/landing/demo-player";
import { LeverageProfile } from "@/components/landing/leverage-profile";

const STEPS = [
  {
    icon: Layers,
    title: "Pick a trade",
    body: "A market, long or short, how much to put in, your starting leverage and a stop. Like any perp.",
  },
  {
    icon: SlidersHorizontal,
    title: "Choose how it protects you",
    body: "Conservative, Balanced or Aggressive sets the prices where your leverage steps down and up. Change any of them if you like.",
  },
  {
    icon: ShieldCheck,
    title: "Your leverage follows the price",
    body: "As price crosses those points your position is resized, with all your money staying in the trade. Your stop rests on Phoenix the whole time.",
  },
];

const cta =
  "inline-flex h-11 items-center justify-center gap-2 rounded-md px-5 text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

export default function Home() {
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-20 px-4 pb-24 pt-10 md:px-6 md:pt-16">
      <section className="grid items-center gap-10 lg:grid-cols-[1.1fr_1fr]">
        <div className="flex flex-col gap-6">
          <p className="text-sm font-medium text-muted-foreground">Protected perps on Phoenix</p>
          <h1 className="text-balance text-3xl font-semibold leading-tight tracking-tight md:text-5xl">
            A normal perp gets riskier when you&apos;re wrong and safer when you&apos;re right.{" "}
            <span className="text-muted-foreground">Ramphub Perp lets you choose the reverse.</span>
          </h1>
          <p className="max-w-xl text-base text-muted-foreground">
            Your leverage steps down at prices you choose as a trade goes against you, and steps up
            as it goes your way. All of your money stays in the trade, and a stop on the exchange
            caps the loss.
          </p>
          <div className="flex flex-wrap gap-3">
            <Link
              href="/trade"
              className={`${cta} bg-primary text-primary-foreground hover:bg-primary/90`}
            >
              Start a protected trade
              <ArrowRight className="h-4 w-4" aria-hidden />
            </Link>
            <a href="#demo" className={`${cta} border border-input hover:bg-accent`}>
              Watch the demo
            </a>
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-5">
          <p className="mb-3 text-sm font-medium">Leverage on a $100 long at 10x</p>
          <LeverageProfile />
        </div>
      </section>

      <section aria-labelledby="how" className="flex flex-col gap-6">
        <h2 id="how" className="text-2xl font-semibold tracking-tight">
          How it works
        </h2>
        <ol className="grid gap-4 md:grid-cols-3">
          {STEPS.map((step, i) => (
            <li
              key={step.title}
              className="flex flex-col gap-3 rounded-xl border border-border bg-card p-5"
            >
              <span className="flex items-center gap-3">
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-muted font-mono text-sm">
                  {i + 1}
                </span>
                <step.icon className="h-5 w-5 text-muted-foreground" aria-hidden />
              </span>
              <h3 className="font-semibold">{step.title}</h3>
              <p className="text-sm text-muted-foreground">{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section
        id="demo"
        aria-labelledby="demo-title"
        className="grid scroll-mt-16 gap-8 lg:grid-cols-[1fr_1.4fr]"
      >
        <div className="flex flex-col gap-3">
          <h2 id="demo-title" className="text-2xl font-semibold tracking-tight">
            See it play out
          </h2>
          <p className="text-muted-foreground">
            $100 long on SOL at 10x from $100, stop at $90, take-profit at $110. Leverage drops to
            7x at $97, 5x at $95 and 3x at $92, and rises to 12x at $103 and 15x at $106. A normal
            10x perp with the same money runs alongside.
          </p>
          <p className="text-sm text-muted-foreground">
            Worked out with the same math the on-chain program uses, before fees and funding.
          </p>
          <Link
            href="/replay"
            className={`${cta} mt-2 self-start border border-input hover:bg-accent`}
          >
            Replay real SOL, BTC and ETH history
            <ArrowRight className="h-4 w-4" aria-hidden />
          </Link>
        </div>
        <div className="rounded-xl border border-border bg-card p-5">
          <DemoPlayer />
        </div>
      </section>

      <section className="flex flex-col items-start gap-4 rounded-xl border border-border bg-card p-6 md:flex-row md:items-center">
        <div className="flex flex-1 flex-col gap-1">
          <h2 className="text-lg font-semibold">Your money only ever goes back to you</h2>
          <p className="text-sm text-muted-foreground">
            Each trade has its own account on Phoenix controlled by the program. No admin key can
            move it, and withdrawals go only to your wallet. Anyone can run the bot that resizes
            positions; it&apos;s paid a small tip and can&apos;t take anything else.
          </p>
        </div>
        <Link
          href="/trade"
          className={`${cta} bg-primary text-primary-foreground hover:bg-primary/90`}
        >
          Open a trade
        </Link>
      </section>
    </div>
  );
}
