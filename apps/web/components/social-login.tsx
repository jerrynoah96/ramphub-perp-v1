"use client";

/**
 * "Continue with Google" through Privy (D-055). Signing in creates a Solana
 * wallet held by Privy's key management: neither Privy nor this app can sign
 * alone, and the app never sees the key. That wallet owns the user's trades
 * exactly like a browser wallet would. Off unless `NEXT_PUBLIC_PRIVY_APP_ID`
 * is set; the rest of the app only sees `useSocialLogin()`.
 */

import { PrivyProvider, useLoginWithOAuth, useLoginWithSiwe, usePrivy } from "@privy-io/react-auth";
import {
  useCreateWallet,
  useExportWallet,
  useSignTransaction,
  useWallets,
  type ConnectedStandardSolanaWallet,
} from "@privy-io/react-auth/solana";
import {
  address,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  type Address,
  type TransactionPartialSigner,
  type TransactionSendingSigner,
} from "@solana/kit";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { config } from "@/lib/config";
import { partialSigner, sendingSigner, type SignWire } from "@/lib/privy-signer";
import { getRpc } from "@/lib/rpc";

export interface SocialLogin {
  /** A Privy app is configured. */
  enabled: boolean;
  /** Privy has loaded and knows whether someone is signed in. */
  ready: boolean;
  /** Redirecting to Google, or coming back from it. */
  pending: boolean;
  /** Signed in with Google, whether or not the wallet is ready yet. */
  authenticated: boolean;
  /** Signed in but the wallet isn't usable yet: being set up, or why it failed. */
  walletStatus: "none" | "setting-up" | "ready" | "failed" | "stalled";
  walletError: string | null;
  /** What Privy reports while the wallet isn't ready, for support. */
  diagnostics: string | null;
  /** Tries setting up the wallet again. */
  retryWallet: () => void;
  email: string | null;
  address: Address | null;
  sendingSigner: TransactionSendingSigner | null;
  signer: TransactionPartialSigner | null;
  login: () => void;
  logout: () => Promise<void>;
  /** Privy's own window that shows the wallet's key, for moving to another wallet. */
  exportKey: () => Promise<void>;
}

const OFF: SocialLogin = {
  enabled: false,
  ready: true,
  pending: false,
  authenticated: false,
  walletStatus: "none",
  walletError: null,
  diagnostics: null,
  retryWallet: () => undefined,
  email: null,
  address: null,
  sendingSigner: null,
  signer: null,
  login: () => undefined,
  logout: async () => undefined,
  exportKey: async () => undefined,
};

const SocialContext = createContext<SocialLogin>(OFF);
export const useSocialLogin = () => useContext(SocialContext);

/** Privy's signing window only knows public clusters; on the local one it signs without it. */
const chain = config.cluster === "mainnet" ? ("solana:mainnet" as const) : undefined;

/** The Google user's own Privy wallet; never another wallet Privy has detected. */
function embedded(wallets: ConnectedStandardSolanaWallet[]) {
  return (
    wallets.find((w) => (w.standardWallet as { isPrivyWallet?: boolean }).isPrivyWallet) ?? null
  );
}

/** A sentence for a failed Google sign-in; null when the user backed out. */
export function loginFailure(error: unknown): string | null {
  const text = String((error as { message?: string })?.message ?? error);
  if (/exited|cancel|closed/i.test(text)) return null;
  if (/not allowed/i.test(text)) {
    return "Google sign-in isn't turned on for this app yet. Connect a wallet instead.";
  }
  if (/origin/i.test(text)) return "This site isn't allowed to sign in with Google yet.";
  if (/invalid code|invalid_credentials|state/i.test(text)) {
    return "The sign-in didn't finish (the link from Google expired or was already used). Try again.";
  }
  return text;
}

function reportLoginFailure(error: unknown) {
  const description = loginFailure(error);
  // One toast per failure, whether it comes back here or through Privy's callback.
  if (description) {
    toast.error("Couldn't sign in with Google", {
      id: "google-login",
      description,
      duration: 12_000,
    });
  }
}

/** The Solana wallet Privy holds for this user, from their account, if any. */
function linkedSolanaWallet(user: ReturnType<typeof usePrivy>["user"]): string | null {
  const found = user?.linkedAccounts.find(
    (a) =>
      a.type === "wallet" &&
      (a as { chainType?: string }).chainType === "solana" &&
      /^privy/.test((a as { walletClientType?: string }).walletClientType ?? ""),
  );
  return (found as { address?: string } | undefined)?.address ?? null;
}

function SocialBridge({ children }: { children: React.ReactNode }) {
  const { ready, authenticated, user, logout } = usePrivy();
  const { initOAuth, loading, state } = useLoginWithOAuth({ onError: reportLoginFailure });
  const { wallets, ready: walletsReady } = useWallets();
  const { createWallet } = useCreateWallet();
  const { signTransaction } = useSignTransaction();
  const { exportWallet } = useExportWallet();
  const [walletError, setWalletError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [stalled, setStalled] = useState(false);

  const wallet = authenticated ? embedded(wallets) : null;
  const linked = authenticated ? linkedSolanaWallet(user) : null;

  // A failure finishing the sign-in after Google sends the user back.
  useEffect(() => {
    if (state.status === "error") reportLoginFailure(state.error);
  }, [state]);

  // Signed in: the address no longer needs Privy's return parameters.
  useEffect(() => {
    if (!authenticated) return;
    const url = new URL(window.location.href);
    if (!url.searchParams.has("privy_oauth_code")) return;
    for (const key of ["privy_oauth_code", "privy_oauth_state", "privy_oauth_provider"]) {
      url.searchParams.delete(key);
    }
    window.history.replaceState(window.history.state, "", url);
  }, [authenticated]);

  // Privy creates the wallet on first sign-in; this covers one that didn't
  // (interrupted, or created later), and says why when it can't.
  const creating = useRef(false);
  useEffect(() => {
    if (!ready || !authenticated || !walletsReady || wallet || linked || creating.current) return;
    creating.current = true;
    createWallet()
      .then(() => setWalletError(null))
      .catch((error: unknown) => {
        const text = String((error as { message?: string })?.message ?? error);
        // Another part of Privy got there first: it will appear shortly.
        if (/already has/i.test(text)) return;
        console.error("[ramphub] Couldn't create the Solana wallet:", error);
        setWalletError(text);
        toast.error("Couldn't set up your wallet", {
          id: "privy-wallet",
          description: `${text}. Try again from the account menu.`,
          duration: 12_000,
        });
      })
      .finally(() => {
        creating.current = false;
      });
  }, [ready, authenticated, walletsReady, wallet, linked, createWallet, attempt]);

  // Still no usable wallet after 20 s: say so instead of spinning.
  const waiting = authenticated && !wallet && !walletError;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setStalled(true), 20_000);
    return () => clearTimeout(timer);
  }, [waiting, attempt]);

  const diagnostics =
    !authenticated || wallet
      ? null
      : [
          `privy ready: ${ready}`,
          `wallet list ready: ${walletsReady}`,
          `wallets listed: ${wallets.length}`,
          `solana wallet on account: ${linked ?? "none"}`,
          `accounts: ${
            user?.linkedAccounts
              .map((a) => {
                const w = a as { chainType?: string; walletClientType?: string };
                return [a.type, w.chainType, w.walletClientType].filter(Boolean).join("/");
              })
              .join(", ") || "none"
          }`,
          `cluster: ${config.cluster}`,
          `origin: ${typeof window === "undefined" ? "" : window.location.origin}`,
        ].join("\n");
  useEffect(() => {
    if (stalled && diagnostics) console.warn("[ramphub] Wallet still not ready:\n" + diagnostics);
  }, [stalled, diagnostics]);

  // Local cluster only: browser tests can't use Google, so they sign in the
  // way a Google user lands, through Privy, with a throwaway Ethereum key
  // (Privy's wallet sign-in). The test supplies `__ramphubTestSign`.
  const { generateSiweMessage, loginWithSiwe } = useLoginWithSiwe();
  useEffect(() => {
    if (config.cluster !== "localnet") return;
    const w = window as unknown as {
      __ramphubTestLogin?: (ethAddress: string) => Promise<void>;
      __ramphubTestSign?: (message: string) => Promise<string>;
    };
    w.__ramphubTestLogin = async (ethAddress) => {
      const message = await generateSiweMessage({ address: ethAddress, chainId: "eip155:1" });
      const signature = await w.__ramphubTestSign!(message);
      await loginWithSiwe({ signature, message });
    };
  }, [generateSiweMessage, loginWithSiwe]);

  const value = useMemo<SocialLogin>(() => {
    const owner = wallet ? address(wallet.address) : null;
    const sign: SignWire | null = wallet
      ? async (transaction) =>
          (await signTransaction({ transaction, wallet, ...(chain ? { chain } : {}) }))
            .signedTransaction
      : null;
    return {
      enabled: true,
      ready,
      pending: loading,
      authenticated,
      walletStatus: !authenticated
        ? "none"
        : owner
          ? "ready"
          : walletError
            ? "failed"
            : stalled
              ? "stalled"
              : "setting-up",
      walletError,
      diagnostics,
      retryWallet: () => {
        setWalletError(null);
        setStalled(false);
        setAttempt((n) => n + 1);
      },
      email: user?.google?.email ?? user?.email?.address ?? null,
      address: owner,
      sendingSigner: owner && sign ? sendingSigner(owner, sign, getRpc()) : null,
      signer: owner && sign ? partialSigner(owner, sign) : null,
      login: () => void initOAuth({ provider: "google" }).catch(reportLoginFailure),
      logout,
      exportKey: () => exportWallet(owner ? { address: owner } : undefined),
    };
  }, [
    wallet,
    signTransaction,
    ready,
    loading,
    authenticated,
    walletError,
    stalled,
    diagnostics,
    user,
    initOAuth,
    logout,
    exportWallet,
  ]);

  return <SocialContext.Provider value={value}>{children}</SocialContext.Provider>;
}

function wsUrl(http: string): string {
  return http.replace(/^http/, "ws");
}

export function SocialLoginProvider({
  theme,
  children,
}: {
  theme: "light" | "dark";
  children: React.ReactNode;
}) {
  const appId = config.privyAppId;
  const privyConfig = useMemo(
    () => ({
      loginMethods: ["google" as const],
      appearance: { theme, walletChainType: "solana-only" as const },
      // Browser wallets connect through the app's own menu. Privy's external
      // wallets stay on all the same: with `disableAllExternalWallets` its
      // wallet list never becomes ready, so no Google wallet is ever created.
      embeddedWallets: {
        ethereum: { createOnLogin: "off" as const },
        solana: { createOnLogin: "users-without-wallets" as const },
        // Privy's window previews a transaction on a public cluster; on the
        // local one that preview would be wrong, so it signs without it.
        ...(config.cluster === "mainnet" ? {} : { showWalletUIs: false }),
      },
      ...(config.cluster === "mainnet"
        ? {
            solana: {
              rpcs: {
                "solana:mainnet": {
                  rpc: createSolanaRpc(config.rpcUrl),
                  rpcSubscriptions: createSolanaRpcSubscriptions(wsUrl(config.rpcUrl)),
                },
              },
            },
          }
        : {}),
    }),
    [theme],
  );
  if (!appId) return <SocialContext.Provider value={OFF}>{children}</SocialContext.Provider>;
  return (
    <PrivyProvider appId={appId} config={privyConfig}>
      <SocialBridge>{children}</SocialBridge>
    </PrivyProvider>
  );
}
