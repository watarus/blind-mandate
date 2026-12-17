import { ZamaSDK, type ClearValue } from "@zama-fhe/sdk";
import { bscTestnet, type FheChain } from "@zama-fhe/sdk/chains";
import { createConfig } from "@zama-fhe/sdk/viem";
import { web } from "@zama-fhe/sdk/web";
import type { Address, EIP1193Provider, Hex, PublicClient, WalletClient } from "viem";
import { RPC_URL } from "./config";
import { ZERO_HANDLE } from "./format";

/**
 * Zama SDK wiring (@zama-fhe/sdk 3.9.2, API verified against the installed
 * package's type definitions):
 *
 * - `createConfig({ chains, publicClient, walletClient, ethereum, relayers })`
 *   from `@zama-fhe/sdk/viem`
 * - `bscTestnet` preset from `@zama-fhe/sdk/chains` (chain 97, relayer
 *   https://relayer.testnet.zama.org, no API key on the testnet group);
 *   only the RPC `network` URL is overridden with VITE_RPC_URL.
 * - `web()` browser relayer from `@zama-fhe/sdk/web` (encrypt worker with
 *   main-thread fallback).
 * - Encrypt: `sdk.encrypt({ values: [{ value, type: "euint64" }],
 *   contractAddress, userAddress })` → `{ encryptedValues, inputProof }`.
 *   All values in one call share the single input proof.
 * - User-decrypt: `sdk.decryption.decryptValues([{ encryptedValue,
 *   contractAddress }])` → record keyed by handle. The SDK acquires the
 *   EIP-712 decryption permit via a wallet signature when none is cached;
 *   the relayer/KMS only releases values the connected account holds ACL on.
 */

export function createZamaSdk(params: {
  publicClient: PublicClient;
  walletClient: WalletClient;
  ethereum: EIP1193Provider;
}): ZamaSDK {
  const chain = {
    ...bscTestnet,
    network: RPC_URL,
  } as const satisfies FheChain;

  const config = createConfig({
    chains: [chain],
    publicClient: params.publicClient,
    walletClient: params.walletClient,
    ethereum: params.ethereum,
    relayers: { [chain.id]: web() },
  });
  return new ZamaSDK(config);
}

/**
 * Encrypt euint64 values for one contract call. The input proof binds the
 * ciphertexts to (contractAddress, userAddress), so the same wallet that
 * encrypts must submit the transaction.
 */
export async function encryptEuint64(
  sdk: ZamaSDK,
  contractAddress: Address,
  userAddress: Address,
  values: bigint[],
): Promise<{ encryptedValues: Hex[]; inputProof: Hex }> {
  const result = await sdk.encrypt({
    values: values.map((value) => ({ value, type: "euint64" as const })),
    contractAddress,
    userAddress,
  });
  return {
    encryptedValues: [...result.encryptedValues],
    inputProof: result.inputProof,
  };
}

/**
 * User-decrypt handles that belong to one contract (BlindMandate for limits /
 * receipts, the token for balances). Returns clear values in input order.
 * Zero handles short-circuit to 0n in the SDK; callers check ZERO_HANDLE
 * first when "unset" must be distinguished from a real zero.
 */
export async function decryptHandles(
  sdk: ZamaSDK,
  contractAddress: Address,
  handles: Hex[],
): Promise<ClearValue[]> {
  const clear = await sdk.decryption.decryptValues(
    handles.map((encryptedValue) => ({ encryptedValue, contractAddress })),
  );
  return handles.map((handle) => clear[handle]);
}

/** Coerce a decrypted euint64 clear value to bigint. */
export function clearToBigInt(value: ClearValue, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  throw new Error(`Could not interpret decrypted ${label} (got ${String(value)}).`);
}

/** Coerce a decrypted ebool receipt to boolean. */
export function clearToBool(value: ClearValue): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "number") return value !== 0;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`Could not interpret decrypted receipt (got ${String(value)}).`);
}

export function isZeroHandle(handle: Hex): boolean {
  return handle.toLowerCase() === ZERO_HANDLE;
}
