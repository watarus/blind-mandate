import { defineChain, isAddress, type Address } from "viem";

/**
 * Runtime configuration, read from Vite env vars (see .env.example).
 * Defaults are the addresses verified on BSC testnet on 2026-12-16 via
 * read-only RPC: the cUSDCMock wrapper, its USDCMock underlying, and the
 * Zama registry pair check (isValid = true).
 */

const DEFAULT_CUSDC = "0xbD875FBC6048461f703691793049Da082CeF9e78";
const DEFAULT_USDC = "0xf468c93b4f9c5fc72698d0674b7c5c61ced124dc";
const DEFAULT_RPC = "https://bsc-testnet-rpc.publicnode.com";

function envAddress(value: string | undefined, fallback: string): Address {
  const candidate = (value ?? "").trim() || fallback;
  if (!isAddress(candidate)) {
    throw new Error(`Invalid address in frontend env: ${candidate}`);
  }
  return candidate;
}

function optionalEnvAddress(value: string | undefined): Address | null {
  const candidate = (value ?? "").trim();
  if (!candidate) return null;
  if (!isAddress(candidate)) {
    throw new Error(`VITE_BLIND_MANDATE_ADDRESS is not a valid address: ${candidate}`);
  }
  return candidate;
}

/**
 * BlindMandate contract address from the build-time env var, or null.
 * When set, it takes precedence over any address deployed from the browser
 * and persisted in localStorage (see below).
 */
export const ENV_BLIND_MANDATE_ADDRESS: Address | null = optionalEnvAddress(
  import.meta.env.VITE_BLIND_MANDATE_ADDRESS as string | undefined,
);

/**
 * localStorage key for a BlindMandate address deployed from this browser.
 * Lets the demo deploy the contract from the owner's wallet and keep using
 * it across reloads without rebuilding with VITE_BLIND_MANDATE_ADDRESS.
 */
export const DEPLOYED_ADDRESS_STORAGE_KEY = "blind-mandate:deployed-address";

/** Address deployed from this browser in a previous session, if any. */
export function loadStoredBlindMandateAddress(): Address | null {
  try {
    const stored = window.localStorage.getItem(DEPLOYED_ADDRESS_STORAGE_KEY);
    return stored && isAddress(stored) ? stored : null;
  } catch {
    return null;
  }
}

export function storeBlindMandateAddress(address: Address): void {
  try {
    window.localStorage.setItem(DEPLOYED_ADDRESS_STORAGE_KEY, address);
  } catch {
    // Storage unavailable (private mode etc.) — the address still applies
    // for this session via React state.
  }
}

export function clearStoredBlindMandateAddress(): void {
  try {
    window.localStorage.removeItem(DEPLOYED_ADDRESS_STORAGE_KEY);
  } catch {
    // Ignore: nothing else to do if storage is unavailable.
  }
}

/** ERC-7984 confidential token (cUSDCMock), 6 decimals. */
export const CUSDC_ADDRESS: Address = envAddress(
  import.meta.env.VITE_CUSDC_ADDRESS as string | undefined,
  DEFAULT_CUSDC,
);

/** Plain ERC-20 underlying (USDCMock), 6 decimals, permissionless mint. */
export const USDC_ADDRESS: Address = envAddress(
  import.meta.env.VITE_USDC_ADDRESS as string | undefined,
  DEFAULT_USDC,
);

export const RPC_URL: string =
  ((import.meta.env.VITE_RPC_URL as string | undefined) ?? "").trim() || DEFAULT_RPC;

/** Zama testnet relayer (no API key on the shared testnet group). */
export const RELAYER_URL = "https://relayer.testnet.zama.org";

export const EXPLORER_URL = "https://testnet.bscscan.com";

/** Token decimals for both USDCMock and cUSDCMock (verified on-chain). */
export const TOKEN_DECIMALS = 6;

/** The four mandate categories, in on-chain index order. */
export const CATEGORIES = ["API credits", "Shopping", "Travel", "Other"] as const;

/** BNB Smart Chain testnet (Chapel), chain id 97. */
export const bscTestnetChain = defineChain({
  id: 97,
  name: "BNB Smart Chain Testnet",
  nativeCurrency: { name: "Test BNB", symbol: "tBNB", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: {
    default: { name: "BscScan Testnet", url: EXPLORER_URL },
  },
  testnet: true,
});

export function explorerAddressUrl(address: string): string {
  return `${EXPLORER_URL}/address/${address}`;
}

export function explorerTxUrl(hash: string): string {
  return `${EXPLORER_URL}/tx/${hash}`;
}
