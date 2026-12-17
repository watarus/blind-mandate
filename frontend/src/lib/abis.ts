/**
 * Minimal ABIs for the contracts the UI talks to.
 *
 * BlindMandate mirrors contracts/BlindMandate.sol exactly (externalEuint64 /
 * euint64 / ebool are bytes32 handles at the ABI level).
 * The token ABIs cover only the verified cUSDCMock / USDCMock surface the
 * demo uses.
 */

export const blindMandateAbi = [
  {
    type: "function",
    name: "createMandate",
    stateMutability: "nonpayable",
    inputs: [
      { name: "agent", type: "address" },
      { name: "token", type: "address" },
      { name: "expiry", type: "uint48" },
      { name: "budget", type: "bytes32" },
      { name: "perTxCap", type: "bytes32" },
      { name: "categoryCaps", type: "bytes32[4]" },
      { name: "inputProof", type: "bytes" },
    ],
    outputs: [{ name: "mandateId", type: "uint256" }],
  },
  {
    type: "function",
    name: "setMerchantAllowed",
    stateMutability: "nonpayable",
    inputs: [
      { name: "mandateId", type: "uint256" },
      { name: "merchant", type: "address" },
      { name: "allowed", type: "bool" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "requestPayment",
    stateMutability: "nonpayable",
    inputs: [
      { name: "mandateId", type: "uint256" },
      { name: "merchant", type: "address" },
      { name: "encryptedAmount", type: "bytes32" },
      { name: "encryptedCategory", type: "bytes32" },
      { name: "inputProof", type: "bytes" },
    ],
    outputs: [{ name: "receipt", type: "bytes32" }],
  },
  {
    type: "function",
    name: "attestFailure",
    stateMutability: "nonpayable",
    inputs: [{ name: "mandateId", type: "uint256" }],
    outputs: [],
  },
  {
    type: "function",
    name: "setPaused",
    stateMutability: "nonpayable",
    inputs: [
      { name: "mandateId", type: "uint256" },
      { name: "paused", type: "bool" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "revokeMandate",
    stateMutability: "nonpayable",
    inputs: [{ name: "mandateId", type: "uint256" }],
    outputs: [],
  },
  {
    type: "function",
    name: "remainingOf",
    stateMutability: "view",
    inputs: [{ name: "mandateId", type: "uint256" }],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "categoryRemainingOf",
    stateMutability: "view",
    inputs: [
      { name: "mandateId", type: "uint256" },
      { name: "category", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "lastReceiptOf",
    stateMutability: "view",
    inputs: [{ name: "mandateId", type: "uint256" }],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "mandateInfo",
    stateMutability: "view",
    inputs: [{ name: "mandateId", type: "uint256" }],
    outputs: [
      { name: "owner", type: "address" },
      { name: "agent", type: "address" },
      { name: "token", type: "address" },
      { name: "expiry", type: "uint48" },
      { name: "active", type: "bool" },
      { name: "paused", type: "bool" },
      { name: "nonce", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "merchantAllowed",
    stateMutability: "view",
    inputs: [
      { name: "mandateId", type: "uint256" },
      { name: "merchant", type: "address" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "nextMandateId",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "event",
    name: "MandateCreated",
    inputs: [
      { name: "mandateId", type: "uint256", indexed: true },
      { name: "owner", type: "address", indexed: true },
      { name: "agent", type: "address", indexed: true },
      { name: "token", type: "address", indexed: false },
      { name: "expiry", type: "uint48", indexed: false },
    ],
  },
  {
    type: "event",
    name: "MerchantAllowlistUpdated",
    inputs: [
      { name: "mandateId", type: "uint256", indexed: true },
      { name: "merchant", type: "address", indexed: true },
      { name: "allowed", type: "bool", indexed: false },
    ],
  },
  {
    type: "event",
    name: "PaymentRequested",
    inputs: [
      { name: "mandateId", type: "uint256", indexed: true },
      { name: "merchant", type: "address", indexed: true },
      { name: "nonce", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "MandatePaused",
    inputs: [
      { name: "mandateId", type: "uint256", indexed: true },
      { name: "paused", type: "bool", indexed: false },
    ],
  },
  {
    type: "event",
    name: "MandateRevoked",
    inputs: [{ name: "mandateId", type: "uint256", indexed: true }],
  },
  { type: "error", name: "NotOwner", inputs: [] },
  { type: "error", name: "NotAgent", inputs: [] },
  { type: "error", name: "MandateInactive", inputs: [] },
  { type: "error", name: "MandateExpired", inputs: [] },
  { type: "error", name: "MerchantNotAllowed", inputs: [] },
  { type: "error", name: "RateLimited", inputs: [] },
  { type: "error", name: "TooManyFailures", inputs: [] },
] as const;

/** cUSDCMock — ERC-7984 wrapper surface used by the demo. */
export const confidentialTokenAbi = [
  {
    type: "function",
    name: "confidentialBalanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "confidentialTransfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "encryptedAmount", type: "bytes32" },
      { name: "inputProof", type: "bytes" },
    ],
    outputs: [{ name: "transferred", type: "bytes32" }],
  },
  {
    type: "function",
    name: "wrap",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "wrapped", type: "bytes32" }],
  },
  {
    type: "function",
    name: "underlying",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "rate",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

/** USDCMock — plain ERC-20 with a permissionless mint (verified on-chain). */
export const usdcMockAbi = [
  {
    type: "function",
    name: "mint",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;
