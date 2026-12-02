/**
 * Phoenix's public builder onboarding API (`/v1/exchange/build-register-ixs`
 * and `/v1/exchange/send-register-ixs`, Rise README "Onboarding Paths"):
 * registers a policy's parent trader and has Phoenix's onboarding key enable
 * it, with no referral code and no permission granted to this program. The
 * trader authority (the policy's PDA) does not sign; the fee payer pays rent
 * and fees and signs first, then the API adds the onboarding signature and
 * submits.
 *
 * The API's instructions are checked before anything is signed
 * (`checkOnboardingResponse`), so a wrong or compromised response cannot get
 * the fee payer to sign anything but these two Phoenix instructions for the
 * expected trader. Shapes follow the Rise SDK's `api/exchange/types.ts`.
 */

import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type Rpc,
  type SolanaRpcApi,
  type TransactionSigner,
} from "@solana/kit";

import { bytesEqual, hexToBytes } from "./codec";
import { PHOENIX_PROGRAM_ID, phoenixTraderAddress } from "./phoenix";

export interface RegisterIxAccountMeta {
  pubkey: string;
  isSigner: boolean;
  isWritable: boolean;
}

export interface RegisterIxInstruction {
  data: number[];
  keys: RegisterIxAccountMeta[];
  programId: string;
}

export interface BuildRegisterIxsRequest {
  traderAuthority: string;
  txFeePayer: string;
  maxPositions?: number;
}

export interface BuildRegisterIxsResponse {
  instructions: RegisterIxInstruction[];
  traderPda: string;
  traderOnboarder: string;
  txFeePayer: string;
  maxPositions: number;
  includeRegisterTrader: boolean;
}

export interface SendRegisterIxsRequest {
  /** Base64 wire transaction signed by the fee payer. */
  transaction: string;
  traderAuthority: string;
  txFeePayer: string;
  maxPositions?: number;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
}

export interface SendRegisterIxsResponse {
  signature: string;
  traderPda: string;
  traderOnboarder: string;
  txFeePayer: string;
  maxPositions: number;
  includeRegisterTrader: boolean;
}

/** `sha256("global:register_trader")[..8]`. */
export const REGISTER_TRADER_DISCRIMINATOR = hexToBytes("4bf3e0a701053320");
/** `sha256("global:set_trader_capabilities_delegated")[..8]`. */
export const SET_TRADER_CAPABILITIES_DELEGATED_DISCRIMINATOR = hexToBytes("cfaa111535235897");
/** The parent's position limit: the API accepts 32 to 128. */
export const ONBOARDING_MAX_POSITIONS = 32;

/** Phoenix capability toggles the onboarding must switch on (Rise `capabilities.rs`). */
const REQUIRED_TOGGLES = [0, 1, 2, 3, 4, 5];

export class OnboardingRejected extends Error {}

const fail = (reason: string): never => {
  throw new OnboardingRejected(`Phoenix onboarding response rejected: ${reason}`);
};

/**
 * Check the API's answer against what was asked for and return its
 * instructions. Accepts only `register_trader` (optional, first) and
 * `set_trader_capabilities_delegated` (last) on Phoenix, for the expected
 * authority's parent trader, with the fee payer signing only as the payer of
 * the registration and the onboarding key signing only the onboarding.
 */
export async function checkOnboardingResponse(
  response: BuildRegisterIxsResponse,
  expected: { traderAuthority: Address; feePayer: Address },
): Promise<Instruction[]> {
  const trader = await phoenixTraderAddress(expected.traderAuthority, 0);
  if (response.txFeePayer !== expected.feePayer) fail("a different fee payer");
  if (response.traderPda !== trader) fail("a different trader account");
  if (response.traderOnboarder === expected.feePayer) fail("the fee payer as onboarder");
  const list = response.instructions;
  const register = list.length === 2 ? list[0] : undefined;
  const onboard = list.at(-1);
  if (list.length < 1 || list.length > 2 || !onboard) fail("not one or two instructions");
  if (Boolean(register) !== response.includeRegisterTrader) {
    fail("the registration and includeRegisterTrader disagree");
  }
  for (const ix of list) {
    if (ix.programId !== PHOENIX_PROGRAM_ID) fail(`an instruction for ${ix.programId}`);
    for (const key of ix.keys) {
      if (
        key.isSigner &&
        key.pubkey !== expected.feePayer &&
        key.pubkey !== response.traderOnboarder
      ) {
        fail(`an unexpected signer ${key.pubkey}`);
      }
    }
  }
  const data = (ix: RegisterIxInstruction) => Uint8Array.from(ix.data);
  if (register) {
    const bytes = data(register);
    if (!bytesEqual(bytes.subarray(0, 8), REGISTER_TRADER_DISCRIMINATOR)) {
      fail("the first instruction is not register_trader");
    }
    // [program, log authority, global config, payer, authority, trader, system]
    const k = register.keys;
    const role = (i: number, pubkey: string, signer: boolean, writable: boolean) =>
      k[i]?.pubkey === pubkey && k[i]?.isSigner === signer && k[i]?.isWritable === writable;
    if (
      k.length !== 7 ||
      !role(3, expected.feePayer, true, true) ||
      !role(4, expected.traderAuthority, false, false) ||
      !role(5, trader, false, true)
    ) {
      fail("register_trader has unexpected accounts");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const maxPositions = view.getUint32(8, true);
    if (bytes.length !== 18 || maxPositions < 32 || maxPositions > 128) {
      fail("register_trader has unexpected parameters");
    }
    // Trader PDA index 0, cross-margin parent (subaccount 0).
    if (bytes[16] !== 0 || bytes[17] !== 0) fail("register_trader is not the parent trader");
  }
  const bytes = data(onboard!);
  if (!bytesEqual(bytes.subarray(0, 8), SET_TRADER_CAPABILITIES_DELEGATED_DISCRIMINATOR)) {
    fail("the last instruction is not set_trader_capabilities_delegated");
  }
  const k = onboard!.keys;
  if (
    k[3]?.pubkey !== response.traderOnboarder ||
    !k[3]?.isSigner ||
    k[5]?.pubkey !== trader ||
    k.some((key) => key.pubkey === expected.feePayer)
  ) {
    fail("set_trader_capabilities_delegated has unexpected accounts");
  }
  // Borsh Vec<(target u8, enabled bool)>: every trading right switched on.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(8, true);
  const toggles = new Map<number, number>();
  for (let i = 0; i < count; i++) toggles.set(bytes[12 + 2 * i]!, bytes[13 + 2 * i]!);
  if (bytes.length !== 12 + 2 * count || REQUIRED_TOGGLES.some((t) => toggles.get(t) !== 1)) {
    fail("the onboarding does not enable every trading right");
  }
  return list.map(toInstruction);
}

function toInstruction(ix: RegisterIxInstruction): Instruction {
  return {
    programAddress: address(ix.programId),
    accounts: ix.keys.map((key) => ({
      address: address(key.pubkey),
      role: key.isSigner
        ? key.isWritable
          ? AccountRole.WRITABLE_SIGNER
          : AccountRole.READONLY_SIGNER
        : key.isWritable
          ? AccountRole.WRITABLE
          : AccountRole.READONLY,
    })),
    data: Uint8Array.from(ix.data),
  };
}

async function post<T>(baseUrl: string, path: string, body: unknown): Promise<T> {
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Phoenix onboarding ${path}: HTTP ${response.status} ${text.slice(0, 300)}`);
  }
  return JSON.parse(text) as T;
}

export function buildRegisterIxs(
  baseUrl: string,
  request: BuildRegisterIxsRequest,
): Promise<BuildRegisterIxsResponse> {
  return post(baseUrl, "/v1/exchange/build-register-ixs", request);
}

export function sendRegisterIxs(
  baseUrl: string,
  request: SendRegisterIxsRequest,
): Promise<SendRegisterIxsResponse> {
  return post(baseUrl, "/v1/exchange/send-register-ixs", request);
}

/**
 * Onboard `traderAuthority`'s parent trader through the API: build, check,
 * have `feePayer` sign (the onboarding key's signature is left for the API),
 * send. Returns the API's answer; the caller waits for the signature.
 */
export async function onboardThroughApi(input: {
  rpc: Rpc<SolanaRpcApi>;
  apiUrl: string;
  traderAuthority: Address;
  feePayer: TransactionSigner;
  maxPositions?: number;
}): Promise<SendRegisterIxsResponse> {
  const request = {
    traderAuthority: input.traderAuthority,
    txFeePayer: input.feePayer.address,
    maxPositions: input.maxPositions ?? ONBOARDING_MAX_POSITIONS,
  };
  const built = await buildRegisterIxs(input.apiUrl, request);
  const instructions = await checkOnboardingResponse(built, {
    traderAuthority: input.traderAuthority,
    feePayer: input.feePayer.address,
  });
  const { value: blockhash } = await input.rpc
    .getLatestBlockhash({ commitment: "confirmed" })
    .send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(input.feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const signed = await partiallySignTransactionMessageWithSigners(message);
  return sendRegisterIxs(input.apiUrl, {
    ...request,
    transaction: getBase64EncodedWireTransaction(signed),
    traderPdaIndex: 0,
    traderSubaccountIndex: 0,
  });
}
