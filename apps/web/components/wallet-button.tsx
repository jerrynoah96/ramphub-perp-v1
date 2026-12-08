"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { useSelectedWalletAccount } from "@solana/react";
import { useConnect, useDisconnect, useWallets, type UiWallet } from "@wallet-standard/react";
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  LogOut,
  PlusCircle,
  RotateCcw,
  Wallet,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { config, DEVNET_SOL_FAUCET_URL, explorerUrl } from "@/lib/config";
import { truncateAddress } from "@/lib/format";
import { fetchJson } from "@/lib/rpc";

import { CrossChainDeposit } from "./cross-chain-deposit";
import { useSession } from "./providers";
import { useSocialLogin } from "./social-login";
import { Button } from "./ui/button";
import { cn, focusRing } from "./ui/cn";
import { Dialog, DialogContent } from "./ui/dialog";

const itemClass = cn(
  "flex h-10 cursor-pointer select-none items-center gap-2 rounded-md px-2 text-sm outline-none",
  "data-[highlighted]:bg-accent data-[disabled]:opacity-50",
);

function WalletOption({ wallet }: { wallet: UiWallet }) {
  const [, setSelected] = useSelectedWalletAccount();
  const [connecting, connect] = useConnect(wallet);
  return (
    <Menu.Item
      className={itemClass}
      disabled={connecting}
      onSelect={async (event) => {
        event.preventDefault();
        try {
          const accounts = await connect();
          const account = accounts.find((a) => a.chains.includes(config.chain)) ?? accounts[0];
          if (account) setSelected(account);
        } catch (error) {
          const message = (error as Error).message ?? "";
          if (!/reject|cancel/i.test(message))
            toast.error("Couldn't connect", { description: message });
        }
      }}
    >
      {wallet.icon ? (
        <img src={wallet.icon} alt="" className="h-5 w-5 rounded" />
      ) : (
        <Wallet className="h-5 w-5" aria-hidden />
      )}
      <span className="flex-1">{wallet.name}</span>
      {connecting && <span className="text-xs text-muted-foreground">Connecting...</span>}
    </Menu.Item>
  );
}

function DisconnectItem({ wallet }: { wallet: UiWallet }) {
  const [, setSelected] = useSelectedWalletAccount();
  const [, disconnect] = useDisconnect(wallet);
  return (
    <Menu.Item
      className={itemClass}
      onSelect={async () => {
        setSelected(undefined);
        await disconnect().catch(() => undefined);
      }}
    >
      <LogOut className="h-4 w-4" aria-hidden />
      Disconnect
    </Menu.Item>
  );
}

/** Google's mark, as its sign-in guidelines ask for on a "Continue with Google" button. */
function GoogleMark() {
  return (
    <svg viewBox="0 0 48 48" className="h-5 w-5" aria-hidden>
      <path
        fill="#FFC107"
        d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.6-.4-3.9z"
      />
      <path
        fill="#FF3D00"
        d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
      />
      <path
        fill="#4CAF50"
        d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"
      />
      <path
        fill="#1976D2"
        d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z"
      />
    </svg>
  );
}

/** Where to send money from an exchange or another wallet. */
/**
 * Devnet demo and local cluster only: test USDC from the control API's
 * faucet, and on devnet a link to Solana's public faucet for SOL, since the
 * demo gives visitors no SOL (D-065).
 */
function TestFunds({ address }: { address: string }) {
  const [busy, setBusy] = useState(false);
  const devnet = config.cluster === "devnet";
  const fund = async () => {
    setBusy(true);
    try {
      const sent = await fetchJson<{ sol?: number; usdc?: number }>(
        `${config.controlUrl}/fund`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            devnet ? { wallet: address, usdc: 1_000 } : { wallet: address, sol: 10, usdc: 1_000 },
          ),
        },
        30_000,
      );
      const usdc = `${(sent.usdc ?? 0).toLocaleString("en-US")} test USDC`;
      toast.success("Test funds sent", {
        description: sent.sol ? `${sent.sol.toLocaleString("en-US")} SOL and ${usdc}.` : `${usdc}.`,
      });
    } catch (error) {
      toast.error("Couldn't send test funds", { description: (error as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      aria-label="Test funds"
      className="flex flex-col gap-2 rounded-lg border border-primary/40 bg-primary/5 p-3"
    >
      <p className="text-sm">
        {devnet
          ? "This is a demo on Solana devnet. Its money is free and has no value."
          : "This is a local test network. Its money is free and has no value."}
      </p>
      <Button onClick={() => void fund()} disabled={busy}>
        {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
        {devnet ? "Get 1,000 test USDC" : "Get 1,000 test USDC + 10 SOL"}
      </Button>
      {devnet && (
        <>
          <a
            href={DEVNET_SOL_FAUCET_URL}
            target="_blank"
            rel="noopener noreferrer"
            className={cn(
              "inline-flex h-10 items-center justify-center gap-2 rounded-md border border-border bg-background px-4 text-sm font-medium hover:bg-accent",
              focusRing,
            )}
          >
            Get free devnet SOL
            <ExternalLink className="h-4 w-4" aria-hidden />
          </a>
          <p className="text-xs text-muted-foreground">
            You need a little SOL for network fees (0.05 is enough). Solana&apos;s faucet sends it
            to the address below.
          </p>
        </>
      )}
    </section>
  );
}

function AddFundsDialog({
  address,
  open,
  onOpenChange,
}: {
  address: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [source, setSource] = useState<"solana" | "other">("solana");
  const aurora = config.auroraAppKey;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Add funds"
        description={
          source === "solana"
            ? "Send USDC on Solana to this address from an exchange or another wallet."
            : "Send a token from another chain; it arrives as USDC on Solana in this wallet."
        }
      >
        <div className="flex flex-col gap-4">
          {aurora && (
            <div
              role="radiogroup"
              aria-label="Where the money comes from"
              className="grid grid-cols-2 gap-1 rounded-md bg-background p-1"
            >
              {(
                [
                  ["solana", "On Solana"],
                  ["other", "From another chain"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={source === value}
                  onClick={() => setSource(value)}
                  className={cn(
                    "h-9 rounded text-sm font-medium",
                    focusRing,
                    source === value
                      ? "bg-accent text-foreground shadow-[inset_0_0_0_1px_var(--border)]"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {aurora && source === "other" ? (
            <CrossChainDeposit recipient={address} appKey={aurora} />
          ) : (
            <>
              {config.controlUrl && <TestFunds address={address} />}
              <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
                <span className="text-xs text-muted-foreground">Your Solana address</span>
                <code className="break-all font-mono text-sm">{address}</code>
                <Button
                  variant="outline"
                  className="self-start"
                  onClick={() =>
                    void navigator.clipboard.writeText(address).then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1_500);
                    })
                  }
                >
                  {copied ? (
                    <Check className="h-4 w-4" aria-hidden />
                  ) : (
                    <Copy className="h-4 w-4" aria-hidden />
                  )}
                  {copied ? "Copied" : "Copy address"}
                </Button>
              </div>
              <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-muted-foreground">
                <li>
                  <span className="text-foreground">USDC</span> is what you trade with. Choose the
                  Solana network when you withdraw from an exchange.
                </li>
                <li>
                  <span className="text-foreground">A little SOL</span> pays network fees and the
                  small deposits a new trade sets aside. 0.05 SOL is enough to start.
                </li>
              </ul>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

const INSTALL = [
  { name: "Phantom", url: "https://phantom.com/download" },
  { name: "Backpack", url: "https://backpack.app/download" },
  { name: "Solflare", url: "https://solflare.com/download" },
];

function WalletList({ wallets }: { wallets: UiWallet[] }) {
  if (wallets.length > 0) {
    return (
      <>
        {wallets.map((wallet) => (
          <WalletOption key={wallet.name} wallet={wallet} />
        ))}
      </>
    );
  }
  return (
    <div className="flex flex-col gap-1 p-2 text-sm">
      <p className="font-medium">No Solana wallet found</p>
      <p className="text-xs text-muted-foreground">
        Install one, then reload this page
        {config.cluster === "localnet"
          ? " and point it at http://127.0.0.1:8899."
          : config.cluster === "devnet"
            ? ", or continue with Google."
            : "."}
      </p>
      <div className="mt-1 flex flex-col">
        {INSTALL.map((w) => (
          <Menu.Item key={w.name} asChild className={itemClass}>
            <a href={w.url} target="_blank" rel="noreferrer">
              <ExternalLink className="h-4 w-4" aria-hidden />
              Get {w.name}
            </a>
          </Menu.Item>
        ))}
      </div>
    </div>
  );
}

const content =
  "z-50 min-w-60 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md";

export function WalletButton({ className }: { className?: string }) {
  const wallets = useWallets().filter((w) => w.chains.includes(config.chain));
  const [selected] = useSelectedWalletAccount();
  const { address } = useSession();
  const social = useSocialLogin();
  const [copied, setCopied] = useState(false);
  const [funding, setFunding] = useState(false);
  const connectedWallet = selected
    ? wallets.find((w) => w.accounts.some((a) => a.address === selected.address))
    : undefined;
  // Signed in with Google and no browser wallet chosen over it.
  const viaGoogle = !selected && social.address !== null && address === social.address;

  if (address) {
    return (
      <>
        <Menu.Root>
          <Menu.Trigger asChild>
            <Button variant="outline" className={cn("font-mono tabular-nums", className)}>
              <span aria-hidden className="hidden h-2 w-2 rounded-full bg-gain sm:inline" />
              {truncateAddress(address)}
            </Button>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content align="end" sideOffset={6} className={content}>
              {viaGoogle && social.email && (
                <Menu.Label className="truncate px-2 py-1.5 text-xs text-muted-foreground">
                  Signed in as {social.email}
                </Menu.Label>
              )}
              <Menu.Item className={itemClass} onSelect={() => setFunding(true)}>
                <PlusCircle className="h-4 w-4" aria-hidden />
                Add funds
              </Menu.Item>
              <Menu.Item
                className={itemClass}
                onSelect={(event) => {
                  event.preventDefault();
                  void navigator.clipboard.writeText(address).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1_500);
                  });
                }}
              >
                {copied ? (
                  <Check className="h-4 w-4" aria-hidden />
                ) : (
                  <Copy className="h-4 w-4" aria-hidden />
                )}
                {copied ? "Copied" : "Copy address"}
              </Menu.Item>
              <Menu.Item asChild className={itemClass}>
                <a href={explorerUrl("address", address)} target="_blank" rel="noreferrer">
                  <ExternalLink className="h-4 w-4" aria-hidden />
                  View on Explorer
                </a>
              </Menu.Item>
              {viaGoogle && (
                <Menu.Item className={itemClass} onSelect={() => void social.exportKey()}>
                  <KeyRound className="h-4 w-4" aria-hidden />
                  Export wallet key
                </Menu.Item>
              )}
              <Menu.Separator className="my-1 h-px bg-border" />
              {connectedWallet && <DisconnectItem wallet={connectedWallet} />}
              {viaGoogle && (
                <Menu.Item className={itemClass} onSelect={() => void social.logout()}>
                  <LogOut className="h-4 w-4" aria-hidden />
                  Log out
                </Menu.Item>
              )}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
        <AddFundsDialog address={address} open={funding} onOpenChange={setFunding} />
      </>
    );
  }

  // Signed in with Google, wallet not usable yet: never look signed out.
  if (social.authenticated && !selected) {
    const stalled = social.walletStatus === "stalled";
    const failed = social.walletStatus === "failed" || stalled;
    return (
      <Menu.Root>
        <Menu.Trigger asChild>
          <Button variant="outline" className={cn("whitespace-nowrap", className)}>
            {failed ? (
              <AlertTriangle className="h-4 w-4 text-destructive" aria-hidden />
            ) : (
              <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
            )}
            {stalled ? "Wallet not loading" : failed ? "Wallet not set up" : "Finishing sign-in..."}
          </Button>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content align="end" sideOffset={6} className={content}>
            {social.email && (
              <Menu.Label className="truncate px-2 py-1.5 text-xs text-muted-foreground">
                Signed in as {social.email}
              </Menu.Label>
            )}
            <p className="max-w-72 px-2 pb-2 text-xs text-muted-foreground">
              {stalled
                ? "Your Solana wallet is taking too long to load. Privy runs it in a secure frame from auth.privy.io; a browser that blocks third-party storage, or an extension, can stop it. Try again, or reload the page."
                : failed
                  ? `Your Solana wallet couldn't be set up: ${social.walletError}`
                  : "Setting up your Solana wallet. This takes a few seconds."}
            </p>
            {failed && (
              <Menu.Item className={itemClass} onSelect={() => social.retryWallet()}>
                <RotateCcw className="h-4 w-4" aria-hidden />
                Try again
              </Menu.Item>
            )}
            {stalled && (
              <Menu.Item className={itemClass} onSelect={() => window.location.reload()}>
                <RotateCcw className="h-4 w-4" aria-hidden />
                Reload the page
              </Menu.Item>
            )}
            {failed && social.diagnostics && (
              <Menu.Item
                className={itemClass}
                onSelect={() => void navigator.clipboard.writeText(social.diagnostics!)}
              >
                <Copy className="h-4 w-4" aria-hidden />
                Copy details for support
              </Menu.Item>
            )}
            <Menu.Separator className="my-1 h-px bg-border" />
            <Menu.Item className={itemClass} onSelect={() => void social.logout()}>
              <LogOut className="h-4 w-4" aria-hidden />
              Log out
            </Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    );
  }

  if (social.enabled) {
    return (
      <Menu.Root>
        <Menu.Trigger asChild>
          <Button
            className={cn("whitespace-nowrap", className)}
            aria-label="Log in or connect wallet"
            disabled={!social.ready || social.pending}
          >
            <Wallet className="h-4 w-4" aria-hidden />
            {social.pending ? "Signing in..." : "Log in"}
          </Button>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content align="end" sideOffset={6} className={content}>
            <Menu.Item className={itemClass} onSelect={() => social.login()}>
              <GoogleMark />
              <span className="flex-1">Continue with Google</span>
            </Menu.Item>
            <Menu.Separator className="my-1 h-px bg-border" />
            <Menu.Label className="px-2 py-1.5 text-xs text-muted-foreground">
              Or connect a wallet
            </Menu.Label>
            <WalletList wallets={wallets} />
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    );
  }

  return (
    <Menu.Root>
      <Menu.Trigger asChild>
        <Button className={cn("whitespace-nowrap", className)} aria-label="Connect wallet">
          <Wallet className="h-4 w-4" aria-hidden />
          Connect<span className="hidden sm:inline"> wallet</span>
        </Button>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" sideOffset={6} className={content}>
          {wallets.length > 0 && (
            <Menu.Label className="px-2 py-1.5 text-xs text-muted-foreground">
              Choose a wallet
            </Menu.Label>
          )}
          <WalletList wallets={wallets} />
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

export { focusRing };
