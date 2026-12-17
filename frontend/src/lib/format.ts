import {
  BaseError,
  ContractFunctionRevertedError,
  formatUnits,
  isAddress,
  parseUnits,
  type Address,
  type Hex,
} from "viem";
import { TOKEN_DECIMALS } from "./config";

export const ZERO_HANDLE =
  "0x0000000000000000000000000000000000000000000000000000000000000000" as Hex;

export function shortAddress(address: string): string {
  return address.length > 14 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

export function shortHash(hash: string): string {
  return hash.length > 18 ? `${hash.slice(0, 10)}…${hash.slice(-6)}` : hash;
}

/** Parse a human amount ("500", "12.5") into 6-decimal base units. */
export function parseAmount(value: string, label: string, allowZero = false): bigint {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${label} is required.`);
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) {
    throw new Error(`${label} must be a number with at most ${TOKEN_DECIMALS} decimals.`);
  }
  const parsed = parseUnits(trimmed, TOKEN_DECIMALS);
  if (parsed < 0n || (!allowZero && parsed === 0n)) {
    throw new Error(`${label} must be ${allowZero ? "zero or more" : "greater than zero"}.`);
  }
  // euint64 ceiling: amounts are encrypted as euint64 in base units.
  if (parsed > 2n ** 64n - 1n) throw new Error(`${label} exceeds the euint64 range.`);
  return parsed;
}

/** Format 6-decimal base units back to a human amount string. */
export function formatAmount(value: bigint): string {
  const formatted = formatUnits(value, TOKEN_DECIMALS);
  return formatted.includes(".") ? formatted.replace(/\.?0+$/, "") : formatted;
}

export function parseAddress(value: string, label: string): Address {
  const trimmed = value.trim();
  if (!isAddress(trimmed)) throw new Error(`${label} is not a valid address.`);
  return trimmed;
}

export function parseMandateId(value: string): bigint {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) throw new Error("Mandate ID must be a non-negative integer.");
  return BigInt(trimmed);
}

const BLIND_MANDATE_ERRORS: Record<string, string> = {
  NotOwner: "NotOwner — the connected wallet is not this mandate's owner. Switch to the owner account.",
  NotAgent: "NotAgent — the connected wallet is not this mandate's agent. Switch to the agent account.",
  MandateInactive: "MandateInactive — the mandate is revoked or paused.",
  MandateExpired: "MandateExpired — the mandate expiry has passed.",
  MerchantNotAllowed: "MerchantNotAllowed — this merchant is not on the mandate allowlist (owner must allowlist it first).",
  RateLimited: "RateLimited — the daily request cap (20) for this mandate is exhausted.",
  TooManyFailures: "TooManyFailures — the owner-attested failure budget (5) is exhausted; the mandate is paused until the owner unpauses it.",
};

/** Turn viem / wallet / SDK errors into a short human-readable message. */
export function describeError(error: unknown): string {
  if (error instanceof BaseError) {
    const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      const name = reverted.data?.errorName;
      if (name && BLIND_MANDATE_ERRORS[name]) return BLIND_MANDATE_ERRORS[name];
      if (name) return `Contract reverted with ${name}.`;
      if (reverted.reason) return `Contract reverted: ${reverted.reason}`;
    }
    if (/user rejected|user denied|rejected the request/i.test(error.shortMessage)) {
      return "Request rejected in the wallet.";
    }
    return error.shortMessage || error.message;
  }
  if (error instanceof Error) {
    if (/user rejected|user denied/i.test(error.message)) return "Request rejected in the wallet.";
    return error.message;
  }
  return String(error);
}
