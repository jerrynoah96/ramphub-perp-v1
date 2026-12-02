/**
 * A Wallet Standard wallet for browser tests on the local network. A fresh
 * Ed25519 key is made for each test on the Node side; the page signs with it
 * through WebCrypto and sends to the local RPC (or LOCALNET_RPC_URL, devnet for
 * the hosted demo). Nothing here is used outside tests, and the key only ever
 * controls test funds.
 */

import { generateKeyPairSync } from "node:crypto";

import { getAddressDecoder } from "@solana/kit";

export interface TestWallet {
  address: string;
  /** Run in the page before any app code (`page.addInitScript`). */
  initScript: string;
}

const ICON =
  "data:image/svg+xml;base64," +
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#7c3aed"/></svg>',
  ).toString("base64");

export function testWallet(
  rpcUrl = process.env.LOCALNET_RPC_URL ?? "http://127.0.0.1:8899",
): TestWallet {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pkcs8 = [...privateKey.export({ format: "der", type: "pkcs8" })];
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const address = getAddressDecoder().decode(raw);
  const config = JSON.stringify({ pkcs8, publicKey: [...raw], address, rpcUrl, icon: ICON });
  return { address, initScript: `(${pageWallet.toString()})(${config});` };
}

/** Runs inside the page. Kept free of imports: it is serialised as text. */
function pageWallet(config: {
  pkcs8: number[];
  publicKey: number[];
  address: string;
  rpcUrl: string;
  icon: string;
}) {
  // The local cluster, and the devnet demo when rehearsed on a local validator.
  const CHAINS = ["solana:localnet", "solana:devnet"];
  const publicKey = new Uint8Array(config.publicKey);
  const key = crypto.subtle.importKey(
    "pkcs8",
    new Uint8Array(config.pkcs8),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const control = ((window as unknown as Record<string, unknown>).__testWallet = {
    reject: false,
    signed: 0,
  });

  function compactU16(bytes: Uint8Array, offset: number): [number, number] {
    let value = 0;
    let size = 0;
    for (;;) {
      const byte = bytes[offset + size]!;
      value |= (byte & 0x7f) << (7 * size);
      size++;
      if ((byte & 0x80) === 0) return [value, size];
    }
  }

  async function sign(transaction: Uint8Array) {
    if (control.reject) throw new Error("User rejected the request.");
    const [count, prefix] = compactU16(transaction, 0);
    const messageStart = prefix + count * 64;
    const message = transaction.slice(messageStart);
    let offset = message[0]! & 0x80 ? 1 : 0;
    const required = message[offset]!;
    offset += 3;
    const [keys, size] = compactU16(message, offset);
    offset += size;
    let index = -1;
    for (let i = 0; i < Math.min(keys, required); i++) {
      const candidate = message.subarray(offset + i * 32, offset + i * 32 + 32);
      if (candidate.every((b, j) => b === publicKey[j])) {
        index = i;
        break;
      }
    }
    if (index < 0) throw new Error("This wallet is not asked to sign.");
    const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", await key, message));
    const signed = transaction.slice();
    signed.set(signature, prefix + index * 64);
    control.signed++;
    return { signed, signature };
  }

  function base64(bytes: Uint8Array) {
    let text = "";
    for (const b of bytes) text += String.fromCharCode(b);
    return btoa(text);
  }

  async function send(signed: Uint8Array) {
    const response = await fetch(config.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "sendTransaction",
        params: [base64(signed), { encoding: "base64", skipPreflight: true }],
      }),
    });
    const body = (await response.json()) as { error?: { message: string } };
    if (body.error) throw new Error(body.error.message);
  }

  const features = ["solana:signAndSendTransaction", "solana:signTransaction"] as const;
  const account = Object.freeze({
    address: config.address,
    publicKey,
    chains: CHAINS,
    features: [...features],
    label: "Test account",
    icon: config.icon,
  });
  let connected = false;
  const listeners = new Set<(properties: { accounts: unknown[] }) => void>();
  const emit = () => listeners.forEach((l) => l({ accounts: connected ? [account] : [] }));

  const wallet = {
    version: "1.0.0",
    name: "Test Wallet",
    icon: config.icon,
    chains: CHAINS,
    get accounts() {
      return connected ? [account] : [];
    },
    features: {
      "standard:connect": {
        version: "1.0.0",
        connect: async () => {
          connected = true;
          emit();
          return { accounts: [account] };
        },
      },
      "standard:disconnect": {
        version: "1.0.0",
        disconnect: async () => {
          connected = false;
          emit();
        },
      },
      "standard:events": {
        version: "1.0.0",
        on: (_event: string, listener: (properties: { accounts: unknown[] }) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: (...inputs: { transaction: Uint8Array }[]) =>
          Promise.all(
            inputs.map(async (input) => ({
              signedTransaction: (await sign(input.transaction)).signed,
            })),
          ),
      },
      "solana:signAndSendTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signAndSendTransaction: (...inputs: { transaction: Uint8Array }[]) =>
          Promise.all(
            inputs.map(async (input) => {
              const { signed, signature } = await sign(input.transaction);
              await send(signed);
              return { signature };
            }),
          ),
      },
    },
  };

  const register = (api: { register: (wallet: unknown) => void }) => api.register(wallet);
  try {
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
  } catch {
    // Older browsers: the app-ready event below still registers it.
  }
  window.addEventListener("wallet-standard:app-ready", (event) =>
    register((event as CustomEvent).detail),
  );
}
