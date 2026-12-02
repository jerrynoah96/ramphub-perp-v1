"use client";

/**
 * "Continue with Google" through Privy (D-055). Signing in creates a Solana
 * wallet held by Privy's key management: neither Privy nor this app can sign
 * alone, and the app never sees the key. That wallet owns the user's trades
 * exactly like a browser wallet would. Off unless `NEXT_PUBLIC_PRIVY_APP_ID`
 * is set; the rest of the app only sees `useSocialLogin()`.
 */

import { PrivyProvider, useLoginWithOAuth, usePrivy } from "@privy-io/react-auth";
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
import { createContext, useContext, useEffect, useMemo, useRef } from "react";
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

function embedded(wallets: ConnectedStandardSolanaWallet[]) {
  return (
    wallets.find((w) => (w.standardWallet as { isPrivyWallet?: boolean }).isPrivyWallet) ??
    wallets[0] ??
    null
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
  return text;
}

function reportLoginFailure(error: unknown) {
  const description = loginFailure(error);
  // One toast per failure, whether it comes back here or through Privy's callback.
  if (description) toast.error("Couldn't sign in with Google", { id: "google-login", description });
}

function SocialBridge({ children }: { children: React.ReactNode }) {
  const { ready, authenticated, user, logout } = usePrivy();
  const { initOAuth, loading } = useLoginWithOAuth({ onError: reportLoginFailure });
  const { wallets, ready: walletsReady } = useWallets();
  const { createWallet } = useCreateWallet();
  const { signTransaction } = useSignTransaction();
  const { exportWallet } = useExportWallet();

  const wallet = authenticated ? embedded(wallets) : null;

  // Privy creates the wallet on first sign-in; this covers a sign-in that
  // was interrupted before it did.
  const creating = useRef(false);
  useEffect(() => {
    if (!ready || !authenticated || !walletsReady || wallet || creating.current) return;
    creating.current = true;
    createWallet()
      .catch(() => undefined)
      .finally(() => {
        creating.current = false;
      });
  }, [ready, authenticated, walletsReady, wallet, createWallet]);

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
      email: user?.google?.email ?? user?.email?.address ?? null,
      address: owner,
      sendingSigner: owner && sign ? sendingSigner(owner, sign, getRpc()) : null,
      signer: owner && sign ? partialSigner(owner, sign) : null,
      login: () => void initOAuth({ provider: "google" }).catch(reportLoginFailure),
      logout,
      exportKey: () => exportWallet(owner ? { address: owner } : undefined),
    };
  }, [wallet, signTransaction, ready, loading, user, initOAuth, logout, exportWallet]);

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
      // Browser wallets connect through the app's own menu, not Privy.
      externalWallets: { disableAllExternalWallets: true },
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
