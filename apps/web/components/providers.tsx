"use client";

import {
  SelectedWalletAccountContextProvider,
  useSelectedWalletAccount,
  useWalletAccountTransactionSendingSigner,
  useWalletAccountTransactionSigner,
} from "@solana/react";
import type { Address, Instruction, TransactionSigner } from "@solana/kit";
import type { UiWalletAccount } from "@wallet-standard/react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { Toaster } from "sonner";

import { config } from "@/lib/config";
import { recordPrice } from "@/lib/history";
import { markPriceUsd } from "@/lib/market";
import { loadVenue, type Venue } from "@/lib/markets";
import { sendWithWallet, type Sent, type Stage } from "@/lib/send";

import { SocialLoginProvider, useSocialLogin, type SocialLogin } from "./social-login";

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

type Theme = "light" | "dark";
const ThemeContext = createContext<{ theme: Theme; toggle: () => void }>({
  theme: "light",
  toggle: () => undefined,
});

/** The theme lives on `<html class="dark">` (set before paint by the layout). */
function subscribeTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}

const themeSnapshot = (): Theme =>
  document.documentElement.classList.contains("dark") ? "dark" : "light";

function ThemeProvider({ children }: { children: React.ReactNode }) {
  const theme = useSyncExternalStore(subscribeTheme, themeSnapshot, () => "light" as Theme);
  const toggle = useCallback(() => {
    const next = themeSnapshot() === "dark" ? "light" : "dark";
    document.documentElement.classList.toggle("dark", next === "dark");
    try {
      localStorage.setItem("bp-theme", next);
    } catch {
      // Private mode: the choice lasts for this page only.
    }
  }, []);
  return <ThemeContext.Provider value={{ theme, toggle }}>{children}</ThemeContext.Provider>;
}

export const useTheme = () => useContext(ThemeContext);

/** Toasts follow the app's theme rather than the system's. */
function ThemedToaster() {
  const { theme } = useTheme();
  return <Toaster position="bottom-right" richColors closeButton theme={theme} />;
}

// ---------------------------------------------------------------------------
// Wallet session
// ---------------------------------------------------------------------------

export interface Session {
  account: UiWalletAccount | null;
  address: Address | null;
  send: ((instructions: Instruction[], onStage?: (stage: Stage) => void) => Promise<Sent>) | null;
  /** Signs without sending (for transactions another party completes and sends). */
  signer: TransactionSigner | null;
}

const SessionContext = createContext<Session>({
  account: null,
  address: null,
  send: null,
  signer: null,
});
export const useSession = () => useContext(SessionContext);

function ConnectedSession({
  account,
  children,
}: {
  account: UiWalletAccount;
  children: React.ReactNode;
}) {
  const sendingSigner = useWalletAccountTransactionSendingSigner(account, config.chain);
  const signer = useWalletAccountTransactionSigner(account, config.chain);
  const send = useCallback(
    (instructions: Instruction[], onStage?: (stage: Stage) => void) =>
      sendWithWallet(sendingSigner, instructions, onStage),
    [sendingSigner],
  );
  const value = useMemo(
    () => ({ account, address: account.address as Address, send, signer }),
    [account, send, signer],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

/** Signed in with Google: the Privy wallet signs, the app sends (D-055). */
function SocialSession({
  social,
  children,
}: {
  social: SocialLogin & {
    address: Address;
    sendingSigner: NonNullable<SocialLogin["sendingSigner"]>;
  };
  children: React.ReactNode;
}) {
  const { address, sendingSigner, signer } = social;
  const send = useCallback(
    (instructions: Instruction[], onStage?: (stage: Stage) => void) =>
      sendWithWallet(sendingSigner, instructions, onStage),
    [sendingSigner],
  );
  const value = useMemo(() => ({ account: null, address, send, signer }), [address, send, signer]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

/** A connected browser wallet comes first; otherwise the Google sign-in's wallet. */
function SessionProvider({ children }: { children: React.ReactNode }) {
  const [account] = useSelectedWalletAccount();
  const social = useSocialLogin();
  if (account && account.chains.includes(config.chain)) {
    return <ConnectedSession account={account}>{children}</ConnectedSession>;
  }
  if (social.address && social.sendingSigner) {
    return (
      <SocialSession
        social={{ ...social, address: social.address, sendingSigner: social.sendingSigner }}
      >
        {children}
      </SocialSession>
    );
  }
  return (
    <SessionContext.Provider value={{ account: null, address: null, send: null, signer: null }}>
      {children}
    </SessionContext.Provider>
  );
}

const WALLET_KEY = "bp-wallet";
const walletState = {
  getSelectedWallet: () => {
    try {
      return localStorage.getItem(WALLET_KEY);
    } catch {
      return null;
    }
  },
  storeSelectedWallet: (key: string) => {
    try {
      localStorage.setItem(WALLET_KEY, key);
    } catch {
      // Not remembered across reloads.
    }
  },
  deleteSelectedWallet: () => {
    try {
      localStorage.removeItem(WALLET_KEY);
    } catch {
      // Nothing stored.
    }
  },
};

// ---------------------------------------------------------------------------
// Markets
// ---------------------------------------------------------------------------

export interface VenueState {
  venue: Venue | null;
  error: string | null;
  /** Re-read prices now (after a trade or a local price move). */
  refresh: () => void;
}

const VenueContext = createContext<VenueState>({
  venue: null,
  error: null,
  refresh: () => undefined,
});
export const useVenue = () => useContext(VenueContext);

/** Prices refresh every two seconds while the page is visible. */
function VenueProvider({ children }: { children: React.ReactNode }) {
  const [venue, setVenue] = useState<Venue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      if (document.visibilityState === "hidden") return;
      loadVenue().then(
        (next) => {
          if (cancelled) return;
          for (const market of next.markets) recordPrice(market.symbol, markPriceUsd(market));
          setVenue(next);
          setError(null);
        },
        (reason: unknown) => {
          if (cancelled) return;
          setError(
            config.cluster === "localnet"
              ? "Can't reach the local cluster. Start it with: pnpm --filter @ramphub-perp/localnet start"
              : config.cluster === "devnet"
                ? "Can't reach the demo's market server. Try again in a minute."
                : `Can't load markets: ${(reason as Error).message}`,
          );
        },
      );
    };
    load();
    const timer = setInterval(load, 2_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [tick]);
  const refresh = useCallback(() => setTick((t) => t + 1), []);
  const value = useMemo(() => ({ venue, error, refresh }), [venue, error, refresh]);
  return <VenueContext.Provider value={value}>{children}</VenueContext.Provider>;
}

function ThemedSocialLogin({ children }: { children: React.ReactNode }) {
  const { theme } = useTheme();
  return <SocialLoginProvider theme={theme}>{children}</SocialLoginProvider>;
}

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <ThemeProvider>
      <ThemedSocialLogin>
        <SelectedWalletAccountContextProvider
          filterWallets={(wallet) => wallet.chains.includes(config.chain)}
          stateSync={walletState}
        >
          <SessionProvider>
            <VenueProvider>
              {children}
              <ThemedToaster />
            </VenueProvider>
          </SessionProvider>
        </SelectedWalletAccountContextProvider>
      </ThemedSocialLogin>
    </ThemeProvider>
  );
}
