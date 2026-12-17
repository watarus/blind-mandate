/**
 * Blind Mandate end-to-end rehearsal on BSC testnet (chain 97).
 *
 * Flow: owner mints USDCMock -> approves -> wraps to cUSDCMock, creates a
 * mandate (budget 500, per-tx cap 100, category caps [200,200,100,0] cUSDC),
 * allowlists the merchant, funds the pool with 500 cUSDC; agent pays 40
 * (within policy) and tries 150 (over per-tx cap, should transfer 0);
 * owner/agent/merchant decrypt remaining budget / receipts / balance.
 *
 * Amounts are token base units (6 decimals), matching the frontend's
 * parseUnits(value, 6) convention.
 *
 * Keys are read at runtime from ../.wallets.json (gitignored) and are never
 * printed. Progress is checkpointed to scripts/.rehearsal-state.json
 * (gitignored) so a re-run resumes instead of duplicating transactions.
 * Dependencies (viem, @zama-fhe/sdk) are resolved from frontend/, where
 * they are installed; the SDK runs with its Node transport
 * (@zama-fhe/sdk/node `node()`) instead of the browser `web()` worker.
 *
 * Usage: node scripts/rehearsal.mjs
 */
import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const frontendRequire = createRequire(join(repoRoot, "frontend", "package.json"));
const { createPublicClient, createWalletClient, defineChain, formatEther, http } =
  frontendRequire("viem");
const { privateKeyToAccount } = frontendRequire("viem/accounts");
const { ZamaSDK } = frontendRequire("@zama-fhe/sdk");
const { createConfig } = frontendRequire("@zama-fhe/sdk/viem");
const { node: nodeTransport } = frontendRequire("@zama-fhe/sdk/node");
const { bscTestnet } = frontendRequire("@zama-fhe/sdk/chains");

const RPC_URL = process.env.BSC_TESTNET_RPC_URL || "https://bsc-testnet-dataseed.bnbchain.org";
const GAS_PRICE = 100_000_000n; // 0.1 gwei, the network's going rate at rehearsal time
const BLIND_MANDATE = "0x140606e903a3c0c6d9bd2dcc4e7bf73ec8a5960d";
const CUSDC = "0xbD875FBC6048461f703691793049Da082CeF9e78";
const USDC = "0xf468c93b4f9c5fc72698d0674b7c5c61ced124dc";
const UNIT = 1_000_000n; // 1 cUSDC in base units (6 decimals)

const chain = defineChain({
  id: 97,
  name: "BNB Smart Chain Testnet",
  nativeCurrency: { name: "Test BNB", symbol: "tBNB", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  testnet: true,
});

const walletsFile = JSON.parse(readFileSync(join(repoRoot, ".wallets.json"), "utf8")).wallets;
const roles = {};
for (const role of ["owner", "agent", "merchant"]) {
  const account = privateKeyToAccount(walletsFile[role].privateKey);
  if (account.address.toLowerCase() !== walletsFile[role].address.toLowerCase()) {
    throw new Error(`${role} key does not match recorded address`);
  }
  roles[role] = {
    account,
    address: account.address,
    walletClient: createWalletClient({ account, chain, transport: http(RPC_URL) }),
  };
}
const publicClient = createPublicClient({ chain, transport: http(RPC_URL) });

function zamaSdkFor(role) {
  const fheChain = { ...bscTestnet, network: RPC_URL };
  const config = createConfig({
    chains: [fheChain],
    publicClient,
    walletClient: roles[role].walletClient,
    relayers: { [fheChain.id]: nodeTransport() },
  });
  return new ZamaSDK(config);
}

async function encryptEuint64(sdk, contractAddress, userAddress, values) {
  const result = await sdk.encrypt({
    values: values.map((value) => ({ value, type: "euint64" })),
    contractAddress,
    userAddress,
  });
  return { encryptedValues: [...result.encryptedValues], inputProof: result.inputProof };
}

async function decryptHandles(sdk, contractAddress, handles) {
  let lastError;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const clear = await sdk.decryption.decryptValues(
        handles.map((encryptedValue) => ({ encryptedValue, contractAddress })),
      );
      return handles.map((handle) => clear[handle]);
    } catch (error) {
      lastError = error;
      console.log(`  decrypt attempt ${attempt} failed: ${error.message ?? error}`);
      if (attempt < 6) await new Promise((r) => setTimeout(r, 10_000));
    }
  }
  throw lastError;
}

// --- ABIs (minimal, mirroring frontend/src/lib/abis.ts) ---
const usdcAbi = [
  { type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
];
const cusdcAbi = [
  { type: "function", name: "wrap", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "confidentialBalanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "confidentialTransfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "encryptedAmount", type: "bytes32" }, { name: "inputProof", type: "bytes" }], outputs: [{ type: "bytes32" }] },
];
const blindMandateAbi = [
  { type: "function", name: "createMandate", stateMutability: "nonpayable", inputs: [{ name: "agent", type: "address" }, { name: "token", type: "address" }, { name: "expiry", type: "uint48" }, { name: "budget", type: "bytes32" }, { name: "perTxCap", type: "bytes32" }, { name: "categoryCaps", type: "bytes32[4]" }, { name: "inputProof", type: "bytes" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "setMerchantAllowed", stateMutability: "nonpayable", inputs: [{ name: "mandateId", type: "uint256" }, { name: "merchant", type: "address" }, { name: "allowed", type: "bool" }], outputs: [] },
  { type: "function", name: "requestPayment", stateMutability: "nonpayable", inputs: [{ name: "mandateId", type: "uint256" }, { name: "merchant", type: "address" }, { name: "encryptedAmount", type: "bytes32" }, { name: "encryptedCategory", type: "bytes32" }, { name: "inputProof", type: "bytes" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "remainingOf", stateMutability: "view", inputs: [{ name: "mandateId", type: "uint256" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "categoryRemainingOf", stateMutability: "view", inputs: [{ name: "mandateId", type: "uint256" }, { name: "category", type: "uint256" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "lastReceiptOf", stateMutability: "view", inputs: [{ name: "mandateId", type: "uint256" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "nextMandateId", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
];

// --- checkpoint state ---
const statePath = join(repoRoot, "scripts", ".rehearsal-state.json");
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { steps: {} };
function saveState() {
  writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
}

async function send(role, label, request) {
  if (state.steps[label]) {
    console.log(`= ${label}: already done (${state.steps[label].hash})`);
    return state.steps[label];
  }
  const { account, address, walletClient } = roles[role];
  const balance = await publicClient.getBalance({ address });
  const estimate = await publicClient.estimateContractGas({ account: address, ...request });
  const gas = (estimate * 120n) / 100n;
  const cost = gas * GAS_PRICE;
  console.log(
    `> ${label}: estimate ${estimate} gas, limit ${gas}, max cost ${formatEther(cost)} tBNB, ` +
      `${role} balance ${formatEther(balance)} tBNB`,
  );
  if (cost > balance) {
    throw new Error(
      `INSUFFICIENT GAS at step "${label}": ${role} balance ${formatEther(balance)} tBNB ` +
        `< max cost ${formatEther(cost)} tBNB (estimate ${estimate} gas @ 0.1 gwei)`,
    );
  }
  const hash = await walletClient.writeContract({ ...request, gas, gasPrice: GAS_PRICE });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${label} reverted: ${hash}`);
  const record = {
    hash,
    gasUsed: receipt.gasUsed.toString(),
    blockNumber: receipt.blockNumber.toString(),
    role,
  };
  state.steps[label] = record;
  saveState();
  console.log(`  ok ${hash} gasUsed=${receipt.gasUsed} block=${receipt.blockNumber}`);
  return record;
}

const clearToBigInt = (v) => (typeof v === "bigint" ? v : BigInt(v));
const clearToBool = (v) =>
  typeof v === "boolean" ? v : typeof v === "bigint" ? v !== 0n : v === "true" || v === 1;

async function main() {
  console.log(`RPC ${RPC_URL} chainId=${await publicClient.getChainId()}`);
  state.balancesBefore = state.balancesBefore ?? {};
  for (const role of Object.keys(roles)) {
    const balance = await publicClient.getBalance({ address: roles[role].address });
    state.balancesBefore[role] ??= formatEther(balance);
    console.log(`${role} ${roles[role].address} ${formatEther(balance)} tBNB`);
  }
  saveState();

  const ownerSdk = zamaSdkFor("owner");
  const agentSdk = zamaSdkFor("agent");
  const merchantSdk = zamaSdkFor("merchant");
  const owner = roles.owner.address;
  const agent = roles.agent.address;
  const merchant = roles.merchant.address;

  // 1. Mint -> approve -> wrap 1000 USDC
  await send("owner", "mint", {
    address: USDC, abi: usdcAbi, functionName: "mint", args: [owner, 1000n * UNIT],
  });
  await send("owner", "approve", {
    address: USDC, abi: usdcAbi, functionName: "approve", args: [CUSDC, 1000n * UNIT],
  });
  await send("owner", "wrap", {
    address: CUSDC, abi: cusdcAbi, functionName: "wrap", args: [owner, 1000n * UNIT],
  });
  const ownerBalanceHandle = await publicClient.readContract({
    address: CUSDC, abi: cusdcAbi, functionName: "confidentialBalanceOf", args: [owner],
  });
  console.log(`owner cUSDC balance handle: ${ownerBalanceHandle}`);
  if (/^0x0+$/.test(ownerBalanceHandle)) throw new Error("owner cUSDC balance handle is zero after wrap");
  state.ownerBalanceHandleAfterWrap = ownerBalanceHandle;
  saveState();

  // 2. Create mandate + allowlist merchant
  if (state.mandateId === undefined) {
    state.mandateId = (
      await publicClient.readContract({
        address: BLIND_MANDATE, abi: blindMandateAbi, functionName: "nextMandateId",
      })
    ).toString();
    saveState();
  }
  const mandateId = BigInt(state.mandateId);
  console.log(`mandateId=${mandateId}`);
  if (!state.steps.createMandate) {
    const expiry = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
    const { encryptedValues, inputProof } = await encryptEuint64(ownerSdk, BLIND_MANDATE, owner, [
      500n * UNIT, // budget
      100n * UNIT, // per-tx cap
      200n * UNIT, 200n * UNIT, 100n * UNIT, 0n, // category caps
    ]);
    await send("owner", "createMandate", {
      address: BLIND_MANDATE, abi: blindMandateAbi, functionName: "createMandate",
      args: [agent, CUSDC, expiry, encryptedValues[0], encryptedValues[1],
        [encryptedValues[2], encryptedValues[3], encryptedValues[4], encryptedValues[5]], inputProof],
    });
  } else {
    console.log(`= createMandate: already done (${state.steps.createMandate.hash})`);
  }
  await send("owner", "allowlistMerchant", {
    address: BLIND_MANDATE, abi: blindMandateAbi, functionName: "setMerchantAllowed",
    args: [mandateId, merchant, true],
  });

  // 3. Fund pool with 500 cUSDC
  if (!state.steps.fundPool) {
    const { encryptedValues, inputProof } = await encryptEuint64(ownerSdk, CUSDC, owner, [500n * UNIT]);
    await send("owner", "fundPool", {
      address: CUSDC, abi: cusdcAbi, functionName: "confidentialTransfer",
      args: [BLIND_MANDATE, encryptedValues[0], inputProof],
    });
  } else {
    console.log(`= fundPool: already done (${state.steps.fundPool.hash})`);
  }

  // 4. Agent payments: 40 within policy, 150 over per-tx cap
  for (const [label, amount] of [["payWithinPolicy", 40n], ["payOverCap", 150n]]) {
    if (!state.steps[label]) {
      const { encryptedValues, inputProof } = await encryptEuint64(agentSdk, BLIND_MANDATE, agent, [
        amount * UNIT, 0n, // amount, category 0
      ]);
      await send("agent", label, {
        address: BLIND_MANDATE, abi: blindMandateAbi, functionName: "requestPayment",
        args: [mandateId, merchant, encryptedValues[0], encryptedValues[1], inputProof],
      });
      state.receiptHandles = state.receiptHandles ?? {};
      state.receiptHandles[label] = await publicClient.readContract({
        address: BLIND_MANDATE, abi: blindMandateAbi, functionName: "lastReceiptOf", args: [mandateId],
      });
      saveState();
      console.log(`  receipt handle (${label}): ${state.receiptHandles[label]}`);
    } else {
      console.log(`= ${label}: already done (${state.steps[label].hash})`);
    }
  }

  // 5. Decryptions
  const remainingHandle = await publicClient.readContract({
    address: BLIND_MANDATE, abi: blindMandateAbi, functionName: "remainingOf", args: [mandateId],
  });
  const categoryHandle = await publicClient.readContract({
    address: BLIND_MANDATE, abi: blindMandateAbi, functionName: "categoryRemainingOf", args: [mandateId, 0n],
  });
  const [remaining, categoryRemaining] = await decryptHandles(ownerSdk, BLIND_MANDATE, [
    remainingHandle, categoryHandle,
  ]);
  console.log(`owner decrypt: remaining=${clearToBigInt(remaining)} category0=${clearToBigInt(categoryRemaining)}`);

  const [receiptWithin, receiptOver] = await decryptHandles(agentSdk, BLIND_MANDATE, [
    state.receiptHandles.payWithinPolicy, state.receiptHandles.payOverCap,
  ]);
  console.log(`agent decrypt: receiptWithin=${clearToBool(receiptWithin)} receiptOverCap=${clearToBool(receiptOver)}`);

  const merchantHandle = await publicClient.readContract({
    address: CUSDC, abi: cusdcAbi, functionName: "confidentialBalanceOf", args: [merchant],
  });
  const [merchantBalance] = await decryptHandles(merchantSdk, CUSDC, [merchantHandle]);
  console.log(`merchant decrypt: balance=${clearToBigInt(merchantBalance)}`);

  const ownerHandleNow = await publicClient.readContract({
    address: CUSDC, abi: cusdcAbi, functionName: "confidentialBalanceOf", args: [owner],
  });
  const [ownerBalance] = await decryptHandles(ownerSdk, CUSDC, [ownerHandleNow]);
  console.log(`owner decrypt: cUSDC balance=${clearToBigInt(ownerBalance)}`);

  state.decrypted = {
    remaining: clearToBigInt(remaining).toString(),
    category0Remaining: clearToBigInt(categoryRemaining).toString(),
    receiptWithinPolicy: clearToBool(receiptWithin),
    receiptOverCap: clearToBool(receiptOver),
    merchantBalance: clearToBigInt(merchantBalance).toString(),
    ownerCusdcBalance: clearToBigInt(ownerBalance).toString(),
  };
  state.balancesAfter = {};
  for (const role of Object.keys(roles)) {
    const balance = await publicClient.getBalance({ address: roles[role].address });
    state.balancesAfter[role] = formatEther(balance);
    console.log(`${role} balance after: ${formatEther(balance)} tBNB`);
  }
  state.completedAt = new Date().toISOString();
  saveState();

  const expected = {
    remaining: (460n * UNIT).toString(),
    category0Remaining: (160n * UNIT).toString(),
    merchantBalance: (40n * UNIT).toString(),
    ownerCusdcBalance: (500n * UNIT).toString(),
  };
  for (const [key, want] of Object.entries(expected)) {
    if (state.decrypted[key] !== want) {
      throw new Error(`decrypted ${key}=${state.decrypted[key]}, expected ${want}`);
    }
  }
  if (!state.decrypted.receiptWithinPolicy || state.decrypted.receiptOverCap) {
    throw new Error(`receipts wrong: ${JSON.stringify(state.decrypted)}`);
  }
  console.log("REHEARSAL OK — all decrypted values match expectations.");
  // The SDK's Node transport keeps the event loop alive after completion;
  // exit explicitly so the script terminates.
  process.exit(0);
}

main().catch((error) => {
  console.error("REHEARSAL FAILED:", error.message ?? error);
  if (error.cause) console.error("cause:", error.cause.message ?? error.cause);
  process.exit(1);
});
