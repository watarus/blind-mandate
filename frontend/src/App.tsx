import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  createPublicClient,
  createWalletClient,
  custom,
  decodeEventLog,
  http,
  isAddress,
  type Address,
  type EIP1193Provider,
  type Hex,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import type { ZamaSDK } from "@zama-fhe/sdk";
import {
  CATEGORIES,
  CUSDC_ADDRESS,
  ENV_BLIND_MANDATE_ADDRESS,
  RELAYER_URL,
  RPC_URL,
  USDC_ADDRESS,
  bscTestnetChain,
  clearStoredBlindMandateAddress,
  explorerAddressUrl,
  explorerTxUrl,
  loadStoredBlindMandateAddress,
  storeBlindMandateAddress,
} from "./lib/config";
import { blindMandateBytecode, blindMandateDeployAbi } from "./contracts/blindMandateArtifact";
import { blindMandateAbi, confidentialTokenAbi, usdcMockAbi } from "./lib/abis";
import {
  describeError,
  formatAmount,
  parseAddress,
  parseAmount,
  parseMandateId,
  shortAddress,
  shortHash,
} from "./lib/format";
import { clearToBigInt, clearToBool, createZamaSdk, decryptHandles, encryptEuint64, isZeroHandle } from "./lib/zama";

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

type LogKind = "info" | "success" | "error" | "tx";
interface LogEntry {
  id: number;
  time: string;
  kind: LogKind;
  message: string;
  hash?: Hex;
}

interface MandateInfo {
  owner: Address;
  agent: Address;
  token: Address;
  expiry: number;
  active: boolean;
  paused: boolean;
  nonce: bigint;
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export default function App() {
  const publicClient = useMemo(
    () => createPublicClient({ chain: bscTestnetChain, transport: http(RPC_URL) }),
    [],
  );

  const [account, setAccount] = useState<Address | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [walletClient, setWalletClient] = useState<WalletClient | null>(null);
  const [sdk, setSdk] = useState<ZamaSDK | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<LogEntry[]>([]);
  const logId = useRef(0);

  // Shared demo state: one mandate, one merchant, across all three panels.
  const [mandateId, setMandateId] = useState("0");
  const [merchant, setMerchant] = useState("");
  const [info, setInfo] = useState<MandateInfo | null>(null);
  const [infoNote, setInfoNote] = useState<string | null>(null);
  const [merchantAllowed, setMerchantAllowed] = useState<boolean | null>(null);

  // Owner form
  const [agentAddress, setAgentAddress] = useState("");
  const [budget, setBudget] = useState("500");
  const [perTxCap, setPerTxCap] = useState("100");
  const [categoryCaps, setCategoryCaps] = useState<string[]>(["200", "150", "100", "50"]);
  const [expiryDays, setExpiryDays] = useState("30");
  const [fundAmount, setFundAmount] = useState("500");
  const [remaining, setRemaining] = useState<{ total: string; categories: string[] } | null>(null);

  // Agent form
  const [payAmount, setPayAmount] = useState("40");
  const [payCategory, setPayCategory] = useState(0);
  const [receipt, setReceipt] = useState<{ ok: boolean; mandateId: string } | null>(null);

  // Balances
  const [usdcBalance, setUsdcBalance] = useState<string | null>(null);
  const [confidentialBalance, setConfidentialBalance] = useState<string | null>(null);
  const [balanceHandle, setBalanceHandle] = useState<Hex | null>(null);

  // Contract address resolution: build-time env var wins; otherwise an
  // address deployed from this browser (persisted in localStorage).
  const [storedAddress, setStoredAddress] = useState<Address | null>(() =>
    loadStoredBlindMandateAddress(),
  );
  const [lastDeploy, setLastDeploy] = useState<{ address: Address; hash: Hex } | null>(null);
  const contractAddress: Address | null = ENV_BLIND_MANDATE_ADDRESS ?? storedAddress;
  const deployed = contractAddress !== null;
  const onChain = chainId === bscTestnetChain.id;
  const ready = account !== null && onChain && walletClient !== null && sdk !== null;

  const pushLog = useCallback((kind: LogKind, message: string, hash?: Hex) => {
    logId.current += 1;
    const entry: LogEntry = {
      id: logId.current,
      time: new Date().toLocaleTimeString([], { hour12: false }),
      kind,
      message,
      hash,
    };
    setLog((prev) => [entry, ...prev].slice(0, 80));
  }, []);

  /** Run an async action with busy state + log reporting. */
  const run = useCallback(
    async (key: string, action: () => Promise<void>) => {
      if (busy) return;
      setBusy(key);
      try {
        await action();
      } catch (error) {
        pushLog("error", describeError(error));
      } finally {
        setBusy(null);
      }
    },
    [busy, pushLog],
  );

  const requireReady = useCallback((): { account: Address; wallet: WalletClient; sdk: ZamaSDK } => {
    if (!account) throw new Error("Connect a wallet first.");
    if (!onChain) throw new Error("Switch the wallet to BNB Smart Chain Testnet (chain 97) first.");
    if (!walletClient || !sdk) throw new Error("Wallet session is still initialising — try again in a moment.");
    return { account, wallet: walletClient, sdk };
  }, [account, onChain, walletClient, sdk]);

  const requireMandate = useCallback((): Address => {
    if (!contractAddress) {
      throw new Error(
        "BlindMandate is not deployed yet — deploy it from the Setup section above, or set VITE_BLIND_MANDATE_ADDRESS.",
      );
    }
    return contractAddress;
  }, [contractAddress]);

  /**
   * Simulate (decodes BlindMandate custom errors before spending gas),
   * submit through the connected wallet, wait for the receipt, and log it.
   */
  const execute = useCallback(
    async (
      label: string,
      request: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] },
    ): Promise<TransactionReceipt> => {
      const { account: from, wallet } = requireReady();
      const { request: prepared } = await publicClient.simulateContract({
        ...request,
        account: from,
      } as Parameters<typeof publicClient.simulateContract>[0]);
      const hash = await wallet.writeContract(prepared as Parameters<WalletClient["writeContract"]>[0]);
      pushLog("tx", `${label} submitted`, hash);
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`${label} reverted on-chain.`);
      pushLog("success", `${label} confirmed in block ${receipt.blockNumber.toString()}`, hash);
      return receipt;
    },
    [publicClient, pushLog, requireReady],
  );

  // ---- wallet lifecycle ---------------------------------------------------

  const switchToTestnet = useCallback(async (ethereum: EIP1193Provider) => {
    try {
      await ethereum.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: "0x61" }], // 97
      });
    } catch (error) {
      const code = (error as { code?: number }).code;
      if (code !== 4902) throw error;
      await ethereum.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: "0x61",
            chainName: "BNB Smart Chain Testnet",
            nativeCurrency: { name: "Test BNB", symbol: "tBNB", decimals: 18 },
            rpcUrls: [RPC_URL],
            blockExplorerUrls: ["https://testnet.bscscan.com"],
          },
        ],
      });
    }
  }, []);

  const connect = useCallback(async () => {
    const ethereum = window.ethereum;
    if (!ethereum) {
      pushLog("error", "No injected wallet found. Install MetaMask (or another EIP-1193 wallet) and reload.");
      return;
    }
    const accounts = (await ethereum.request({ method: "eth_requestAccounts" })) as string[];
    await switchToTestnet(ethereum);
    const chainHex = (await ethereum.request({ method: "eth_chainId" })) as string;
    if (accounts[0] && isAddress(accounts[0])) setAccount(accounts[0]);
    setChainId(parseInt(chainHex, 16));
    pushLog("success", `Wallet connected: ${accounts[0] ? shortAddress(accounts[0]) : "unknown"} on chain ${parseInt(chainHex, 16)}.`);
  }, [pushLog, switchToTestnet]);

  /**
   * Deploy BlindMandate straight from the connected browser wallet, so no
   * private key ever leaves the wallet (no Hardhat keystore export). The
   * deployer pays tBNB gas and becomes the wallet that creates mandates as
   * owner. On success the address is persisted in localStorage and used
   * immediately by all panels (unless VITE_BLIND_MANDATE_ADDRESS is set,
   * which takes precedence).
   */
  const deployContract = () =>
    run("deploy", async () => {
      const ethereum = window.ethereum;
      if (!ethereum) {
        throw new Error("No injected wallet found. Install MetaMask (or another EIP-1193 wallet) and reload.");
      }
      let from = account;
      if (!from) {
        const accounts = (await ethereum.request({ method: "eth_requestAccounts" })) as string[];
        if (!accounts[0] || !isAddress(accounts[0])) throw new Error("Wallet returned no usable account.");
        from = accounts[0];
        setAccount(from);
      }
      // Prompt a switch to BSC testnet if the wallet is on another chain.
      let currentChain = parseInt((await ethereum.request({ method: "eth_chainId" })) as string, 16);
      if (currentChain !== bscTestnetChain.id) {
        pushLog("info", `Wallet is on chain ${currentChain} — requesting a switch to BNB Smart Chain Testnet (97)…`);
        await switchToTestnet(ethereum);
        currentChain = parseInt((await ethereum.request({ method: "eth_chainId" })) as string, 16);
        setChainId(currentChain);
        if (currentChain !== bscTestnetChain.id) {
          throw new Error(`Still on chain ${currentChain}. Switch the wallet to BNB Smart Chain Testnet (chain 97) and retry.`);
        }
      } else {
        setChainId(currentChain);
      }
      const wallet = createWalletClient({
        account: from,
        chain: bscTestnetChain,
        transport: custom(ethereum),
      });
      pushLog(
        "info",
        `Deploying BlindMandate from ${shortAddress(from)} — confirm in the wallet. The deployer pays tBNB gas; this wallet then creates mandates as owner.`,
      );
      const hash = await wallet.deployContract({
        abi: blindMandateDeployAbi,
        bytecode: blindMandateBytecode,
      });
      pushLog("tx", "BlindMandate deployment submitted", hash);
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error("Deployment transaction reverted on-chain.");
      if (!receipt.contractAddress) throw new Error("Deployment confirmed but the receipt has no contract address.");
      const address = receipt.contractAddress;
      storeBlindMandateAddress(address);
      setStoredAddress(address);
      setLastDeploy({ address, hash });
      setInfo(null);
      setInfoNote(null);
      pushLog("success", `BlindMandate deployed at ${address}. The panels below now use this contract.`, hash);
    });

  const forgetStoredAddress = () => {
    clearStoredBlindMandateAddress();
    setStoredAddress(null);
    setLastDeploy(null);
    setInfo(null);
    pushLog("info", "Forgot the browser-deployed contract address. The contract itself stays on-chain; deploy again or set VITE_BLIND_MANDATE_ADDRESS to reconnect.");
  };

  useEffect(() => {
    const ethereum = window.ethereum;
    if (!ethereum?.on) return;
    const onAccounts = (accounts: unknown) => {
      const list = accounts as string[];
      setAccount(list[0] && isAddress(list[0]) ? list[0] : null);
      setConfidentialBalance(null);
      setBalanceHandle(null);
      if (list[0]) pushLog("info", `Active account switched to ${shortAddress(list[0])}. The panels now act as this wallet.`);
    };
    const onChainChanged = (chainHex: unknown) => setChainId(parseInt(chainHex as string, 16));
    ethereum.on("accountsChanged", onAccounts);
    ethereum.on("chainChanged", onChainChanged);
    return () => {
      ethereum.removeListener?.("accountsChanged", onAccounts);
      ethereum.removeListener?.("chainChanged", onChainChanged);
    };
  }, [pushLog]);

  // Rebuild viem wallet client + Zama SDK whenever the account / chain changes.
  useEffect(() => {
    if (!account || !onChain || !window.ethereum) {
      setWalletClient(null);
      setSdk((prev) => {
        prev?.dispose();
        return null;
      });
      return;
    }
    const wallet = createWalletClient({
      account,
      chain: bscTestnetChain,
      transport: custom(window.ethereum),
    });
    const nextSdk = createZamaSdk({ publicClient, walletClient: wallet, ethereum: window.ethereum });
    setWalletClient(wallet);
    setSdk((prev) => {
      prev?.dispose();
      return nextSdk;
    });
  }, [account, onChain, publicClient]);

  // ---- reads ---------------------------------------------------------------

  const refreshInfo = useCallback(async () => {
    if (!contractAddress) return;
    const id = parseMandateId(mandateId);
    const result = await publicClient.readContract({
      address: contractAddress,
      abi: blindMandateAbi,
      functionName: "mandateInfo",
      args: [id],
    });
    const [owner, agent, token, expiry, active, paused, nonce] = result;
    if (owner === ZERO_ADDRESS) {
      setInfo(null);
      setMerchantAllowed(null);
      setInfoNote(`Mandate ${id.toString()} does not exist yet. Create one in the Owner panel.`);
      return;
    }
    setInfoNote(null);
    setInfo({ owner, agent, token, expiry: Number(expiry), active, paused, nonce });
    if (isAddress(merchant.trim())) {
      const allowed = await publicClient.readContract({
        address: contractAddress,
        abi: blindMandateAbi,
        functionName: "merchantAllowed",
        args: [id, merchant.trim() as Address],
      });
      setMerchantAllowed(allowed);
    } else {
      setMerchantAllowed(null);
    }
  }, [contractAddress, mandateId, merchant, publicClient]);

  useEffect(() => {
    if (!contractAddress || !/^\d+$/.test(mandateId.trim())) return;
    const timer = setTimeout(() => {
      refreshInfo().catch((error) => setInfoNote(describeError(error)));
    }, 400);
    return () => clearTimeout(timer);
  }, [contractAddress, mandateId, refreshInfo]);

  const refreshUsdcBalance = useCallback(async () => {
    if (!account) return;
    const balance = await publicClient.readContract({
      address: USDC_ADDRESS,
      abi: usdcMockAbi,
      functionName: "balanceOf",
      args: [account],
    });
    setUsdcBalance(formatAmount(balance));
  }, [account, publicClient]);

  useEffect(() => {
    refreshUsdcBalance().catch(() => setUsdcBalance(null));
  }, [refreshUsdcBalance]);

  // ---- owner actions ---------------------------------------------------------

  const createMandate = () =>
    run("create", async () => {
      const { account: owner, sdk: zama } = requireReady();
      const contract = requireMandate();
      const agent = parseAddress(agentAddress, "Agent address");
      if (agent.toLowerCase() === owner.toLowerCase()) {
        throw new Error("Agent must be a different wallet from the owner — the agent must not hold the owner's decryption rights.");
      }
      const days = Number(expiryDays);
      if (!Number.isInteger(days) || days < 1 || days > 3650) {
        throw new Error("Expiry must be a whole number of days between 1 and 3650.");
      }
      const values = [
        parseAmount(budget, "Total budget"),
        parseAmount(perTxCap, "Per-transaction cap"),
        ...categoryCaps.map((cap, i) => parseAmount(cap, `${CATEGORIES[i]} cap`, true)),
      ];
      pushLog("info", "Encrypting budget, per-transaction cap and 4 category caps under one input proof…");
      const { encryptedValues, inputProof } = await encryptEuint64(zama, contract, owner, values);
      const expiry = Math.floor(Date.now() / 1000) + days * 86_400;
      const receipt = await execute("Create mandate", {
        address: contract,
        abi: blindMandateAbi,
        functionName: "createMandate",
        args: [
          agent,
          CUSDC_ADDRESS,
          expiry,
          encryptedValues[0],
          encryptedValues[1],
          [encryptedValues[2], encryptedValues[3], encryptedValues[4], encryptedValues[5]],
          inputProof,
        ],
      });
      for (const logEntry of receipt.logs) {
        if (logEntry.address.toLowerCase() !== contract.toLowerCase()) continue;
        try {
          const decoded = decodeEventLog({ abi: blindMandateAbi, data: logEntry.data, topics: logEntry.topics });
          if (decoded.eventName === "MandateCreated") {
            const id = (decoded.args as { mandateId: bigint }).mandateId;
            setMandateId(id.toString());
            pushLog("success", `Mandate ${id.toString()} created. Its limits exist on-chain only as ciphertext handles.`);
            return;
          }
        } catch {
          // Not a BlindMandate event we decode; keep scanning.
        }
      }
      pushLog("info", "Mandate created, but the MandateCreated event was not found in the receipt logs. Check nextMandateId on BscScan.");
    });

  const mintUsdc = () =>
    run("mint", async () => {
      const { account: owner } = requireReady();
      const amount = parseAmount(fundAmount, "Funding amount");
      await execute(`Mint ${formatAmount(amount)} USDCMock`, {
        address: USDC_ADDRESS,
        abi: usdcMockAbi,
        functionName: "mint",
        args: [owner, amount],
      });
      await refreshUsdcBalance();
    });

  const approveWrapper = () =>
    run("approve", async () => {
      const amount = parseAmount(fundAmount, "Funding amount");
      await execute(`Approve cUSDCMock wrapper for ${formatAmount(amount)} USDCMock`, {
        address: USDC_ADDRESS,
        abi: usdcMockAbi,
        functionName: "approve",
        args: [CUSDC_ADDRESS, amount],
      });
    });

  const wrapToSelf = () =>
    run("wrap", async () => {
      const { account: owner } = requireReady();
      const amount = parseAmount(fundAmount, "Funding amount");
      await execute(`Wrap ${formatAmount(amount)} USDCMock into cUSDCMock`, {
        address: CUSDC_ADDRESS,
        abi: confidentialTokenAbi,
        functionName: "wrap",
        args: [owner, amount],
      });
      await refreshUsdcBalance();
    });

  const fundPool = () =>
    run("fund", async () => {
      const { account: owner, sdk: zama } = requireReady();
      const contract = requireMandate();
      const amount = parseAmount(fundAmount, "Funding amount");
      pushLog("info", "Encrypting the pool funding amount for the confidential token…");
      const { encryptedValues, inputProof } = await encryptEuint64(zama, CUSDC_ADDRESS, owner, [amount]);
      await execute("Confidential transfer to BlindMandate pool", {
        address: CUSDC_ADDRESS,
        abi: confidentialTokenAbi,
        functionName: "confidentialTransfer",
        args: [contract, encryptedValues[0], inputProof],
      });
      pushLog("info", "Pool funded. Observers see a transfer happened — not how much. Note: an insufficient confidential balance transfers 0 instead of reverting, so decrypt your cUSDC balance in the Merchant panel if a payment later fails unexpectedly.");
    });

  const runFundingSequence = () =>
    run("fund-all", async () => {
      const { account: owner, sdk: zama } = requireReady();
      const contract = requireMandate();
      const amount = parseAmount(fundAmount, "Funding amount");
      await execute(`Mint ${formatAmount(amount)} USDCMock`, {
        address: USDC_ADDRESS,
        abi: usdcMockAbi,
        functionName: "mint",
        args: [owner, amount],
      });
      await execute("Approve cUSDCMock wrapper", {
        address: USDC_ADDRESS,
        abi: usdcMockAbi,
        functionName: "approve",
        args: [CUSDC_ADDRESS, amount],
      });
      await execute(`Wrap ${formatAmount(amount)} into cUSDCMock`, {
        address: CUSDC_ADDRESS,
        abi: confidentialTokenAbi,
        functionName: "wrap",
        args: [owner, amount],
      });
      const { encryptedValues, inputProof } = await encryptEuint64(zama, CUSDC_ADDRESS, owner, [amount]);
      await execute("Confidential transfer to BlindMandate pool", {
        address: CUSDC_ADDRESS,
        abi: confidentialTokenAbi,
        functionName: "confidentialTransfer",
        args: [contract, encryptedValues[0], inputProof],
      });
      await refreshUsdcBalance();
    });

  const setAllowlist = (allowed: boolean) =>
    run(allowed ? "allow" : "disallow", async () => {
      requireReady();
      const contract = requireMandate();
      const id = parseMandateId(mandateId);
      const target = parseAddress(merchant, "Merchant address");
      await execute(`${allowed ? "Allowlist" : "Remove"} merchant ${shortAddress(target)}`, {
        address: contract,
        abi: blindMandateAbi,
        functionName: "setMerchantAllowed",
        args: [id, target, allowed],
      });
      await refreshInfo();
    });

  const decryptRemaining = () =>
    run("remaining", async () => {
      const { sdk: zama } = requireReady();
      const contract = requireMandate();
      const id = parseMandateId(mandateId);
      const handles = await Promise.all([
        publicClient.readContract({ address: contract, abi: blindMandateAbi, functionName: "remainingOf", args: [id] }),
        ...CATEGORIES.map((_, i) =>
          publicClient.readContract({
            address: contract,
            abi: blindMandateAbi,
            functionName: "categoryRemainingOf",
            args: [id, BigInt(i)],
          }),
        ),
      ]);
      if (handles.every((h) => isZeroHandle(h))) {
        throw new Error(`Mandate ${id.toString()} has no encrypted state — it probably does not exist yet.`);
      }
      pushLog("info", "Decrypting remaining budget (wallet signature authorises the permit; only the owner holds ACL on these handles)…");
      const clear = await decryptHandles(zama, contract, handles);
      setRemaining({
        total: formatAmount(clearToBigInt(clear[0], "remaining budget")),
        categories: clear.slice(1).map((v, i) => formatAmount(clearToBigInt(v, `${CATEGORIES[i]} remaining`))),
      });
      pushLog("success", "Remaining budget decrypted locally. Nothing about it was revealed on-chain.");
    });

  const ownerControl = (key: string, label: string, functionName: string, extraArgs: unknown[] = []) =>
    run(key, async () => {
      requireReady();
      const contract = requireMandate();
      const id = parseMandateId(mandateId);
      await execute(`${label} (mandate ${id.toString()})`, {
        address: contract,
        abi: blindMandateAbi,
        functionName,
        args: [id, ...extraArgs],
      });
      await refreshInfo();
    });

  // ---- agent actions ---------------------------------------------------------

  const decryptReceipt = useCallback(
    async (zama: ZamaSDK, contract: Address, id: bigint): Promise<boolean> => {
      const handle = await publicClient.readContract({
        address: contract,
        abi: blindMandateAbi,
        functionName: "lastReceiptOf",
        args: [id],
      });
      if (isZeroHandle(handle)) {
        throw new Error("No payment receipt yet for this mandate — the agent has not submitted a request.");
      }
      const [clear] = await decryptHandles(zama, contract, [handle]);
      const ok = clearToBool(clear);
      setReceipt({ ok, mandateId: id.toString() });
      return ok;
    },
    [publicClient],
  );

  const requestPayment = () =>
    run("pay", async () => {
      const { account: agent, sdk: zama } = requireReady();
      const contract = requireMandate();
      const id = parseMandateId(mandateId);
      const target = parseAddress(merchant, "Merchant address");
      const amount = parseAmount(payAmount, "Payment amount");
      pushLog("info", `Encrypting amount and category (${CATEGORIES[payCategory]}) — neither is visible on-chain…`);
      const { encryptedValues, inputProof } = await encryptEuint64(zama, contract, agent, [
        amount,
        BigInt(payCategory),
      ]);
      await execute(`Payment request to ${shortAddress(target)}`, {
        address: contract,
        abi: blindMandateAbi,
        functionName: "requestPayment",
        args: [id, target, encryptedValues[0], encryptedValues[1], inputProof],
      });
      pushLog("info", "Decrypting the encrypted receipt (owner + agent hold ACL; the merchant and public do not)…");
      const ok = await decryptReceipt(zama, contract, id);
      pushLog(
        ok ? "success" : "info",
        ok
          ? "Receipt: PAID in full. The merchant can now decrypt its new balance."
          : "Receipt: NOT PAID — 0 was transferred. The chain does not reveal whether the per-transaction cap, the category cap, the total budget, or the pool balance was the binding limit.",
      );
      await refreshInfo();
    });

  const checkReceipt = () =>
    run("receipt", async () => {
      const { sdk: zama } = requireReady();
      const contract = requireMandate();
      const id = parseMandateId(mandateId);
      const ok = await decryptReceipt(zama, contract, id);
      pushLog("info", `Last receipt for mandate ${id.toString()}: ${ok ? "PAID" : "NOT PAID (0 transferred)"}.`);
    });

  // ---- merchant actions --------------------------------------------------------

  const decryptBalance = () =>
    run("balance", async () => {
      const { account: holder, sdk: zama } = requireReady();
      const handle = await publicClient.readContract({
        address: CUSDC_ADDRESS,
        abi: confidentialTokenAbi,
        functionName: "confidentialBalanceOf",
        args: [holder],
      });
      setBalanceHandle(handle);
      if (isZeroHandle(handle)) {
        setConfidentialBalance("0");
        pushLog("info", "This wallet has never held cUSDCMock (zero balance handle).");
        return;
      }
      pushLog("info", "Decrypting confidential balance via the Zama relayer (permit signature may be requested)…");
      const [clear] = await decryptHandles(zama, CUSDC_ADDRESS, [handle]);
      const value = formatAmount(clearToBigInt(clear, "confidential balance"));
      setConfidentialBalance(value);
      pushLog("success", `Confidential balance decrypted: ${value} cUSDC. Only this wallet could decrypt it.`);
    });

  // ---- role matching -------------------------------------------------------------

  const roleBadge = (role: "owner" | "agent" | "merchant") => {
    if (!account) return <span className="badge badge-muted">no wallet connected</span>;
    if (role === "merchant") {
      return isAddress(merchant.trim()) && merchant.trim().toLowerCase() === account.toLowerCase() ? (
        <span className="badge badge-ok">connected wallet is this merchant</span>
      ) : (
        <span className="badge badge-muted">connect the merchant wallet to act here</span>
      );
    }
    if (!info) return <span className="badge badge-muted">connect the {role} wallet to act here</span>;
    const expected = role === "owner" ? info.owner : info.agent;
    return expected.toLowerCase() === account.toLowerCase() ? (
      <span className="badge badge-ok">connected wallet is the {role}</span>
    ) : (
      <span className="badge badge-warn">connected wallet is not the {role} of mandate {mandateId}</span>
    );
  };

  const busyLabel = (key: string, label: string) => (busy === key ? "Working…" : label);
  const contractDisabled = !deployed || !ready || busy !== null;
  const tokenDisabled = !ready || busy !== null;

  return (
    <div className="page">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">Blind Mandate</span>
          <span className="brand-sub">confidential spending policy for AI agents</span>
        </div>
        <div className="topbar-actions">
          <span className="pill">BSC testnet · chain 97</span>
          {contractAddress ? (
            <a className="pill pill-link" href={explorerAddressUrl(contractAddress)} target="_blank" rel="noreferrer">
              Contract {shortAddress(contractAddress)} ↗
            </a>
          ) : (
            <span className="pill pill-warn">contract not deployed yet</span>
          )}
          {account ? (
            <>
              <span className={`pill ${onChain ? "pill-ok" : "pill-warn"}`}>
                {shortAddress(account)}{onChain ? "" : ` · wrong chain (${chainId ?? "?"})`}
              </span>
              {!onChain && (
                <button className="btn btn-primary btn-small" onClick={() => window.ethereum && switchToTestnet(window.ethereum).catch((e) => pushLog("error", describeError(e)))}>
                  Switch to BSC testnet
                </button>
              )}
            </>
          ) : (
            <button className="btn btn-primary btn-small" onClick={() => connect().catch((e) => pushLog("error", describeError(e)))}>
              Connect wallet
            </button>
          )}
        </div>
      </header>

      <main>
        <section className="hero">
          <div className="hero-copy">
            <p className="eyebrow">Zama Developer Program · Mainnet Season 6 · BNB Privacy Hackathon</p>
            <h1>Give your AI agent a credit card.<br />Not your bank statement.</h1>
            <p className="lede">
              An owner sets an encrypted budget, per-transaction cap and per-category caps. The agent pays
              allowlisted merchants in a confidential token, and the contract enforces the policy under FHE:
              a request inside policy pays in full, a request outside policy transfers 0 — and reveals
              nothing about which limit it hit. Neither the agent, the merchant, nor the public can learn
              the limits, the amounts, or how much budget remains.
            </p>
            <div className="hero-points">
              <div><strong>Encrypted policy</strong><span>Budget, caps and categories are ciphertexts, checked homomorphically.</span></div>
              <div><strong>Silent rejection</strong><span>Over-policy requests move 0 and leak no reason — no probing oracle beyond one bounded bit.</span></div>
              <div><strong>Real payments</strong><span>ERC-7984 cUSDCMock on BSC testnet; merchants decrypt only what they received.</span></div>
            </div>
          </div>
          <div className="chain-view" aria-label="What a public observer sees for a payment">
            <div className="chain-view-head">
              <span>PaymentRequested — as seen on BscScan</span>
              <span className="badge badge-muted">public view</span>
            </div>
            <dl>
              <div><dt>mandate</dt><dd>#{mandateId || "0"}</dd></div>
              <div><dt>merchant</dt><dd>{isAddress(merchant.trim()) ? shortAddress(merchant.trim()) : "0x…allowlisted"}</dd></div>
              <div><dt>amount</dt><dd className="redacted">encrypted handle</dd></div>
              <div><dt>category</dt><dd className="redacted">encrypted handle</dd></div>
              <div><dt>paid?</dt><dd className="redacted">encrypted receipt</dd></div>
              <div><dt>remaining budget</dt><dd className="redacted">encrypted handle</dd></div>
            </dl>
            <p>Addresses and timing are public metadata. Every value that matters is a ciphertext.</p>
          </div>
        </section>

        <section className={`setup-strip${deployed ? "" : " setup-strip-pending"}`} aria-label="Contract setup">
          <div className="setup-copy">
            <h2>Setup · BlindMandate contract</h2>
            {ENV_BLIND_MANDATE_ADDRESS ? (
              <p>
                Using the contract from <code>VITE_BLIND_MANDATE_ADDRESS</code>:{" "}
                <AddressLink address={ENV_BLIND_MANDATE_ADDRESS} />. This build-time address takes
                precedence over any browser deployment.
              </p>
            ) : contractAddress ? (
              <p>
                Deployed from this browser: <AddressLink address={contractAddress} />. The address is
                saved in localStorage, so reloads keep using it; all panels below already target this
                contract.
                {lastDeploy && (
                  <>
                    {" "}Deployment transaction:{" "}
                    <a href={explorerTxUrl(lastDeploy.hash)} target="_blank" rel="noreferrer" className="mono">
                      {shortHash(lastDeploy.hash)} ↗
                    </a>
                  </>
                )}
              </p>
            ) : (
              <p>
                <strong>Not deployed yet.</strong> Deploy BlindMandate to BNB Smart Chain Testnet (chain
                97) directly from your browser wallet — the connected wallet pays tBNB gas and becomes
                the owner wallet that creates mandates. No private key ever leaves the wallet. Until
                then, mandate creation and payments are disabled, but the token flows below (mint, wrap,
                balance decryption) already work.
              </p>
            )}
          </div>
          {!ENV_BLIND_MANDATE_ADDRESS && (
            <div className="setup-actions">
              <button className="btn btn-primary" disabled={busy !== null} onClick={deployContract}>
                {busy === "deploy"
                  ? "Deploying… confirm in wallet"
                  : contractAddress
                    ? "Deploy a fresh copy"
                    : account
                      ? "Deploy BlindMandate from this wallet"
                      : "Connect wallet & deploy"}
              </button>
              {storedAddress && (
                <button className="btn btn-ghost" disabled={busy !== null} onClick={forgetStoredAddress}>
                  Forget stored address
                </button>
              )}
              {!account && <span className="hint">You will be asked to connect and switch to chain 97 first.</span>}
              {account && !onChain && (
                <span className="hint">Wallet is on chain {chainId ?? "?"} — deploying will prompt a switch to BSC testnet (97).</span>
              )}
            </div>
          )}
        </section>

        <section className="explainer">
          <div className="explainer-card">
            <h2>What stays encrypted</h2>
            <table>
              <tbody>
                <tr><td>Total budget &amp; remaining</td><td className="enc">encrypted</td></tr>
                <tr><td>Per-transaction cap</td><td className="enc">encrypted</td></tr>
                <tr><td>Category caps, remaining &amp; chosen category</td><td className="enc">encrypted</td></tr>
                <tr><td>Payment amount &amp; transferred amount</td><td className="enc">encrypted</td></tr>
                <tr><td>Policy decision (receipt)</td><td className="enc">encrypted</td></tr>
                <tr><td>Pool &amp; merchant balances</td><td className="enc">encrypted</td></tr>
                <tr><td>Owner / agent / merchant addresses, allowlist, expiry, nonce, timing</td><td className="pub">public</td></tr>
              </tbody>
            </table>
          </div>
          <div className="explainer-card">
            <h2>Who can decrypt what</h2>
            <table>
              <thead><tr><th>Value</th><th>Owner</th><th>Agent</th><th>Merchant</th><th>Public</th></tr></thead>
              <tbody>
                <tr><td>Limits &amp; remaining</td><td className="yes">yes</td><td className="no">no</td><td className="no">no</td><td className="no">no</td></tr>
                <tr><td>Receipt (paid / not paid)</td><td className="yes">yes</td><td className="yes">yes</td><td className="no">no</td><td className="no">no</td></tr>
                <tr><td>Merchant&apos;s received amount</td><td className="no">no</td><td className="no">no</td><td className="yes">yes</td><td className="no">no</td></tr>
                <tr><td>Anything else</td><td className="no">no</td><td className="no">no</td><td className="no">no</td><td className="no">no</td></tr>
              </tbody>
            </table>
            <p className="explainer-note">
              Decryption is gated by on-chain ACL grants, not by this UI. The agent&apos;s single bit of
              feedback is bounded by a daily request cap (20) and an owner-attested failure budget (5)
              that auto-pauses the mandate — probing the limits costs real payments and burns budget.
            </p>
          </div>
          <div className="explainer-card">
            <h2>One browser, three wallets</h2>
            <p>
              The demo uses three separate wallets — owner, agent, merchant. This page always acts as
              whichever account is currently connected, so switch accounts inside your wallet to change
              roles. Each panel shows whether the connected wallet matches its role for the selected
              mandate.
            </p>
            <ol className="demo-steps">
              <li><strong>Owner</strong> creates the mandate, funds the pool, allowlists the merchant.</li>
              <li><strong>Agent</strong> submits an encrypted payment request.</li>
              <li><strong>Merchant</strong> decrypts its balance; <strong>owner</strong> decrypts what remains.</li>
            </ol>
            <p className="explainer-note">Every wallet needs a little tBNB on BSC testnet for gas.</p>
          </div>
        </section>

        <section className="mandate-strip">
          <div className="mandate-strip-head">
            <h2>Selected mandate</h2>
            <div className="mandate-id-row">
              <label>
                Mandate ID
                <input value={mandateId} onChange={(e) => setMandateId(e.target.value)} inputMode="numeric" aria-label="Mandate ID" />
              </label>
              <button className="btn btn-ghost btn-small" disabled={!deployed || busy !== null} onClick={() => run("refresh", refreshInfo)}>
                {busyLabel("refresh", "Refresh")}
              </button>
            </div>
          </div>
          {!deployed ? (
            <p className="muted">Mandate state will appear here once the contract is deployed (Setup section above) and a mandate is created.</p>
          ) : info ? (
            <dl className="info-grid">
              <div><dt>Owner</dt><dd><AddressLink address={info.owner} /></dd></div>
              <div><dt>Agent</dt><dd><AddressLink address={info.agent} /></dd></div>
              <div><dt>Token</dt><dd><AddressLink address={info.token} /></dd></div>
              <div><dt>Expiry</dt><dd>{new Date(info.expiry * 1000).toLocaleString()}</dd></div>
              <div><dt>Status</dt><dd>{info.active ? (info.paused ? "active · paused" : "active") : "revoked"}</dd></div>
              <div><dt>Payment requests (nonce)</dt><dd>{info.nonce.toString()}</dd></div>
              <div>
                <dt>Merchant {isAddress(merchant.trim()) ? shortAddress(merchant.trim()) : "(enter below)"}</dt>
                <dd>{merchantAllowed === null ? "—" : merchantAllowed ? "allowlisted" : "not allowlisted"}</dd>
              </div>
            </dl>
          ) : (
            <p className="muted">{infoNote ?? "Loading mandate state…"}</p>
          )}
        </section>

        <section className="panels">
          {/* ---------------- Owner ---------------- */}
          <article className="panel panel-owner">
            <header>
              <div>
                <h2>Owner</h2>
                <p>Sets the encrypted policy, funds the pool, controls the mandate. Only the owner can decrypt limits and remaining budget.</p>
              </div>
              {roleBadge("owner")}
            </header>

            <div className="panel-section">
              <h3>1 · Create mandate</h3>
              <Field label="Agent address" hint="The AI agent's own wallet. It will never be able to decrypt the limits below.">
                <input value={agentAddress} onChange={(e) => setAgentAddress(e.target.value)} placeholder="0x…" spellCheck={false} />
              </Field>
              <div className="grid-2">
                <Field label="Total budget"><AmountInput value={budget} onChange={setBudget} /></Field>
                <Field label="Per-transaction cap"><AmountInput value={perTxCap} onChange={setPerTxCap} /></Field>
              </div>
              <div className="grid-2">
                {CATEGORIES.map((name, i) => (
                  <Field key={name} label={`${name} cap`}>
                    <AmountInput
                      value={categoryCaps[i]}
                      onChange={(v) => setCategoryCaps((prev) => prev.map((c, j) => (j === i ? v : c)))}
                    />
                  </Field>
                ))}
              </div>
              <Field label="Expiry (days from now)">
                <input value={expiryDays} onChange={(e) => setExpiryDays(e.target.value)} inputMode="numeric" />
              </Field>
              <button className="btn btn-primary btn-block" disabled={contractDisabled} onClick={createMandate}>
                {busyLabel("create", "Encrypt policy & create mandate")}
              </button>
              <p className="hint">All six values are encrypted client-side under a single input proof. The chain only ever sees handles.</p>
            </div>

            <div className="panel-section">
              <h3>2 · Fund the pool</h3>
              <Field label="Funding amount" hint={usdcBalance !== null ? `Connected wallet holds ${usdcBalance} USDCMock (plaintext).` : undefined}>
                <AmountInput value={fundAmount} onChange={setFundAmount} />
              </Field>
              <div className="button-stack">
                <button className="btn btn-block" disabled={tokenDisabled} onClick={mintUsdc}>{busyLabel("mint", "a. Mint USDCMock to my wallet")}</button>
                <button className="btn btn-block" disabled={tokenDisabled} onClick={approveWrapper}>{busyLabel("approve", "b. Approve cUSDCMock wrapper")}</button>
                <button className="btn btn-block" disabled={tokenDisabled} onClick={wrapToSelf}>{busyLabel("wrap", "c. Wrap into cUSDCMock (shield)")}</button>
                <button className="btn btn-block" disabled={contractDisabled} onClick={fundPool}>{busyLabel("fund", "d. Confidential transfer to BlindMandate pool")}</button>
                <button className="btn btn-primary btn-block" disabled={contractDisabled} onClick={runFundingSequence}>{busyLabel("fund-all", "Run full sequence a → d")}</button>
              </div>
              <p className="hint">Steps a–c work before deployment. Step d moves an encrypted amount into the contract pool that payments draw from.</p>
            </div>

            <div className="panel-section">
              <h3>3 · Merchant allowlist &amp; controls</h3>
              <Field label="Merchant address" hint="Shared with the Agent and Merchant panels. The allowlist itself is public; amounts are not.">
                <input value={merchant} onChange={(e) => setMerchant(e.target.value)} placeholder="0x…" spellCheck={false} />
              </Field>
              <div className="button-row">
                <button className="btn" disabled={contractDisabled} onClick={() => setAllowlist(true)}>{busyLabel("allow", "Allowlist merchant")}</button>
                <button className="btn btn-ghost" disabled={contractDisabled} onClick={() => setAllowlist(false)}>{busyLabel("disallow", "Remove")}</button>
              </div>
              <div className="button-row">
                <button className="btn btn-ghost" disabled={contractDisabled} onClick={() => ownerControl("pause", "Pause mandate", "setPaused", [true])}>{busyLabel("pause", "Pause")}</button>
                <button className="btn btn-ghost" disabled={contractDisabled} onClick={() => ownerControl("unpause", "Unpause mandate (resets failure budget)", "setPaused", [false])}>{busyLabel("unpause", "Unpause")}</button>
                <button className="btn btn-danger" disabled={contractDisabled} onClick={() => ownerControl("revoke", "Revoke mandate", "revokeMandate")}>{busyLabel("revoke", "Revoke")}</button>
              </div>
              <div className="button-row">
                <button className="btn btn-ghost" disabled={contractDisabled} onClick={checkReceipt}>{busyLabel("receipt", "Decrypt last receipt")}</button>
                <button className="btn btn-ghost" disabled={contractDisabled} onClick={() => ownerControl("attest", "Attest failure", "attestFailure")}>{busyLabel("attest", "Attest failure")}</button>
              </div>
              <p className="hint">Attesting 5 failures auto-pauses the mandate — this is what bounds limit-probing by a compromised agent. Unpausing resets the counter.</p>
            </div>

            <div className="panel-section">
              <h3>4 · Remaining budget (owner-only decryption)</h3>
              <button className="btn btn-primary btn-block" disabled={contractDisabled} onClick={decryptRemaining}>
                {busyLabel("remaining", "Decrypt remaining budget")}
              </button>
              {remaining && (
                <dl className="result-grid">
                  <div className="result-total"><dt>Total remaining</dt><dd>{remaining.total} cUSDC</dd></div>
                  {CATEGORIES.map((name, i) => (
                    <div key={name}><dt>{name}</dt><dd>{remaining.categories[i]} cUSDC</dd></div>
                  ))}
                </dl>
              )}
            </div>
          </article>

          {/* ---------------- Agent ---------------- */}
          <article className="panel">
            <header>
              <div>
                <h2>Agent</h2>
                <p>The AI agent&apos;s wallet. It can request payments but cannot decrypt the budget, caps, category remaining, or what actually transferred.</p>
              </div>
              {roleBadge("agent")}
            </header>

            <div className="panel-section">
              <h3>Request a payment</h3>
              <Field label="Mandate ID">
                <input value={mandateId} onChange={(e) => setMandateId(e.target.value)} inputMode="numeric" />
              </Field>
              <Field label="Merchant address">
                <input value={merchant} onChange={(e) => setMerchant(e.target.value)} placeholder="0x…" spellCheck={false} />
              </Field>
              <Field label="Amount">
                <AmountInput value={payAmount} onChange={setPayAmount} />
              </Field>
              <Field label="Category" hint="Encrypted before submission — the merchant and public never learn which category was charged.">
                <select value={payCategory} onChange={(e) => setPayCategory(Number(e.target.value))}>
                  {CATEGORIES.map((name, i) => (
                    <option key={name} value={i}>{name}</option>
                  ))}
                </select>
              </Field>
              <button className="btn btn-primary btn-block" disabled={contractDisabled} onClick={requestPayment}>
                {busyLabel("pay", "Encrypt & submit payment request")}
              </button>
              <p className="hint">
                The contract checks amount ≤ per-transaction cap, total remaining and category remaining
                homomorphically, then pays in full or transfers 0. Try an amount above the cap: the
                transaction still succeeds, the merchant receives nothing, and no reason is revealed.
              </p>
            </div>

            <div className="panel-section">
              <h3>Encrypted receipt</h3>
              {receipt ? (
                <div className={`receipt ${receipt.ok ? "receipt-ok" : "receipt-fail"}`}>
                  <strong>{receipt.ok ? "PAID" : "NOT PAID"}</strong>
                  <span>
                    {receipt.ok
                      ? `Mandate ${receipt.mandateId} paid in full.`
                      : `Mandate ${receipt.mandateId} transferred 0. Which limit bound the request stays encrypted.`}
                  </span>
                </div>
              ) : (
                <p className="muted">No receipt decrypted yet. Submitting a payment decrypts it automatically; the owner and agent are the only accounts with ACL on it.</p>
              )}
              <button className="btn btn-ghost btn-block" disabled={contractDisabled} onClick={checkReceipt}>
                {busyLabel("receipt", "Decrypt last receipt")}
              </button>
            </div>

            <div className="panel-section">
              <h3>What the agent cannot do</h3>
              <ul className="plain-list">
                <li>Read the budget, caps, or remaining amounts — no ACL, decryption is refused by the KMS.</li>
                <li>Pay a merchant the owner has not allowlisted.</li>
                <li>Probe limits for free: successful probes cost real money, failures burn the owner-attested budget, and requests are capped at 20 per day.</li>
              </ul>
            </div>
          </article>

          {/* ---------------- Merchant ---------------- */}
          <article className="panel">
            <header>
              <div>
                <h2>Merchant</h2>
                <p>An allowlisted payee. It knows its own prices and can decrypt its own balance — nothing about the mandate behind the payment.</p>
              </div>
              {roleBadge("merchant")}
            </header>

            <div className="panel-section">
              <h3>Confidential balance</h3>
              <p className="muted">
                {account
                  ? <>Connected wallet <AddressLink address={account} />{usdcBalance !== null ? <> · {usdcBalance} USDCMock (plaintext)</> : null}</>
                  : "Connect the merchant wallet to decrypt its cUSDC balance."}
              </p>
              <button className="btn btn-primary btn-block" disabled={tokenDisabled} onClick={decryptBalance}>
                {busyLabel("balance", "Decrypt my cUSDC balance")}
              </button>
              {confidentialBalance !== null && (
                <div className="balance-result">
                  <span>Confidential balance</span>
                  <strong>{confidentialBalance} cUSDC</strong>
                </div>
              )}
              {balanceHandle && (
                <p className="hint mono">Balance handle: {shortHash(balanceHandle)} — this ciphertext is all the chain shows.</p>
              )}
              <p className="hint">
                Reads <code>confidentialBalanceOf</code> on cUSDCMock, then user-decrypts the handle through
                the Zama relayer. A wallet signature authorises a decryption permit; the KMS releases the
                value only to the account holding ACL on it.
              </p>
            </div>

            <div className="panel-section">
              <h3>Getting paid</h3>
              <ol className="demo-steps">
                <li>Owner allowlists this merchant address on the mandate.</li>
                <li>Agent submits an encrypted request naming this address.</li>
                <li>If the request is inside policy, cUSDC lands here — decrypt the balance to confirm. If it is outside policy, exactly 0 arrives and the balance is unchanged.</li>
              </ol>
              <p className="hint">Fulfilment stays off-chain: the merchant ships once its decrypted balance shows the payment.</p>
            </div>

            <div className="panel-section">
              <h3>Contracts</h3>
              <dl className="contract-list">
                <div><dt>BlindMandate</dt><dd>{contractAddress ? <AddressLink address={contractAddress} /> : "not deployed yet"}</dd></div>
                <div><dt>cUSDCMock (ERC-7984)</dt><dd><AddressLink address={CUSDC_ADDRESS} /></dd></div>
                <div><dt>USDCMock (underlying)</dt><dd><AddressLink address={USDC_ADDRESS} /></dd></div>
                <div><dt>Zama relayer</dt><dd className="mono">{RELAYER_URL}</dd></div>
              </dl>
            </div>
          </article>
        </section>

        <section className="log-panel">
          <div className="log-head">
            <h2>Activity</h2>
            {log.length > 0 && (
              <button className="btn btn-ghost btn-small" onClick={() => setLog([])}>Clear</button>
            )}
          </div>
          {log.length === 0 ? (
            <p className="muted">Transactions, decryptions and errors will appear here with BscScan links. Connect a wallet to begin — start with the owner account.</p>
          ) : (
            <ul className="log-list">
              {log.map((entry) => (
                <li key={entry.id} className={`log-${entry.kind}`}>
                  <span className="log-time">{entry.time}</span>
                  <span className="log-message">{entry.message}</span>
                  {entry.hash && (
                    <a href={explorerTxUrl(entry.hash)} target="_blank" rel="noreferrer" className="mono">
                      {shortHash(entry.hash)} ↗
                    </a>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </main>

      <footer>
        <p>
          Blind Mandate — confidential spending-policy wallet for AI agents. FHE enforcement via the Zama
          Protocol, ERC-7984 confidential token, BNB Smart Chain testnet (chain 97). Testnet only: test
          tokens, no real funds.
        </p>
      </footer>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

function AmountInput({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <span className="amount-input">
      <input value={value} onChange={(e) => onChange(e.target.value)} inputMode="decimal" aria-label="Amount in cUSDC" />
      <span className="amount-unit">cUSDC</span>
    </span>
  );
}

function AddressLink({ address }: { address: string }) {
  return (
    <a href={explorerAddressUrl(address)} target="_blank" rel="noreferrer" className="mono address-link" title={address}>
      {shortAddress(address)} ↗
    </a>
  );
}
