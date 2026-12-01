"use client";

import * as Menu from "@radix-ui/react-dropdown-menu";
import { useSelectedWalletAccount } from "@solana/react";
import { useConnect, useDisconnect, useWallets, type UiWallet } from "@wallet-standard/react";
import { Check, Copy, ExternalLink, LogOut, Wallet } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { config, explorerUrl } from "@/lib/config";
import { truncateAddress } from "@/lib/format";

import { Button } from "./ui/button";
import { cn, focusRing } from "./ui/cn";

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

const INSTALL = [
  { name: "Phantom", url: "https://phantom.com/download" },
  { name: "Backpack", url: "https://backpack.app/download" },
  { name: "Solflare", url: "https://solflare.com/download" },
];

export function WalletButton({ className }: { className?: string }) {
  const wallets = useWallets().filter((w) => w.chains.includes(config.chain));
  const [selected] = useSelectedWalletAccount();
  const [copied, setCopied] = useState(false);
  const connectedWallet = selected
    ? wallets.find((w) => w.accounts.some((a) => a.address === selected.address))
    : undefined;

  const content =
    "z-50 min-w-60 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md";

  if (selected) {
    return (
      <Menu.Root>
        <Menu.Trigger asChild>
          <Button variant="outline" className={cn("font-mono tabular-nums", className)}>
            <span aria-hidden className="hidden h-2 w-2 rounded-full bg-gain sm:inline" />
            {truncateAddress(selected.address)}
          </Button>
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content align="end" sideOffset={6} className={content}>
            <Menu.Item
              className={itemClass}
              onSelect={(event) => {
                event.preventDefault();
                void navigator.clipboard.writeText(selected.address).then(() => {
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
              <a href={explorerUrl("address", selected.address)} target="_blank" rel="noreferrer">
                <ExternalLink className="h-4 w-4" aria-hidden />
                View on Explorer
              </a>
            </Menu.Item>
            <Menu.Separator className="my-1 h-px bg-border" />
            {connectedWallet && <DisconnectItem wallet={connectedWallet} />}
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
          {wallets.length > 0 ? (
            <>
              <Menu.Label className="px-2 py-1.5 text-xs text-muted-foreground">
                Choose a wallet
              </Menu.Label>
              {wallets.map((wallet) => (
                <WalletOption key={wallet.name} wallet={wallet} />
              ))}
            </>
          ) : (
            <div className="flex flex-col gap-1 p-2 text-sm">
              <p className="font-medium">No Solana wallet found</p>
              <p className="text-xs text-muted-foreground">
                Install one, then reload this page
                {config.cluster === "localnet" ? " and point it at http://127.0.0.1:8899." : "."}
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
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

export { focusRing };
