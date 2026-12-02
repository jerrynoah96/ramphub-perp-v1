"use client";

import { Moon, Sun } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { config } from "@/lib/config";

import { Logo } from "./logo";
import { useTheme } from "./providers";
import { Button } from "./ui/button";
import { cn, focusRing } from "./ui/cn";
import { WalletButton } from "./wallet-button";

const NAV = [
  { href: "/trade", label: "Trade" },
  { href: "/positions", label: "Positions" },
  { href: "/replay", label: "Replay" },
];

export function Header() {
  const pathname = usePathname();
  const { theme, toggle } = useTheme();
  return (
    <header className="sticky top-0 z-30 border-b border-border bg-background">
      <div className="flex h-12 items-center gap-2 px-3 md:gap-5 md:px-4">
        <Link
          href="/"
          aria-label="Ramphub Perp home"
          className={cn("flex items-center gap-2 rounded-md", focusRing)}
        >
          <Logo className="h-6 w-6" />
          <span className="hidden text-sm font-semibold tracking-tight sm:inline">Ramphub</span>
        </Link>
        <nav aria-label="Main" className="flex items-center gap-1">
          {NAV.map((item) => {
            const active = pathname?.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "rounded-md px-1.5 py-1.5 text-[13px] transition-colors duration-150 sm:px-2.5",
                  focusRing,
                  active
                    ? "font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>
        <div className="ml-auto flex items-center gap-1 sm:gap-2">
          {config.cluster !== "mainnet" && (
            <span
              className="hidden items-center gap-1.5 rounded border border-floor/30 bg-floor-soft px-2 py-0.5 text-[11px] font-medium text-floor md:inline-flex"
              title="Prices and money on this network are not real"
            >
              <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-floor" />
              {config.cluster === "devnet" ? "Devnet demo" : "Localnet"}
            </span>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={toggle}
            aria-label={theme === "dark" ? "Use light theme" : "Use dark theme"}
          >
            {theme === "dark" ? (
              <Sun className="h-4 w-4" aria-hidden />
            ) : (
              <Moon className="h-4 w-4" aria-hidden />
            )}
          </Button>
          <WalletButton className="h-8 px-2 text-[13px] sm:px-3" />
        </div>
      </div>
    </header>
  );
}
