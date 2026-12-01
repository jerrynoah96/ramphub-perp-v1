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
    <header className="sticky top-0 z-30 border-b border-border bg-background/90 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-2 px-4 md:gap-4 md:px-6">
        <Link href="/" className={cn("flex items-center gap-2 rounded-md", focusRing)}>
          <Logo className="h-7 w-7" />
          <span className="hidden font-semibold tracking-tight sm:inline">Ramphub Perp</span>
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
                  "rounded-md px-2.5 py-2 text-sm transition-colors duration-150 sm:px-3",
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
        <div className="ml-auto flex items-center gap-2">
          {config.cluster !== "mainnet" && (
            <span
              className="hidden rounded-full bg-floor-soft px-2 py-0.5 text-xs font-medium text-floor md:inline"
              title="Prices and money on this network are not real"
            >
              Local network
            </span>
          )}
          <Button
            variant="ghost"
            size="icon"
            onClick={toggle}
            aria-label={theme === "dark" ? "Use light theme" : "Use dark theme"}
          >
            {theme === "dark" ? (
              <Sun className="h-4 w-4" aria-hidden />
            ) : (
              <Moon className="h-4 w-4" aria-hidden />
            )}
          </Button>
          <WalletButton className="max-sm:h-9 max-sm:px-3" />
        </div>
      </div>
    </header>
  );
}
