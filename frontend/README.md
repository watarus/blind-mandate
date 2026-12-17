# Blind Mandate — Frontend

Single-page demo UI for **Blind Mandate**, a confidential spending-policy
wallet for AI agents (Zama FHE, ERC-7984 confidential token, BNB Smart Chain
testnet, chain 97). An owner sets an encrypted budget / per-transaction cap /
per-category caps; the agent pays allowlisted merchants; the contract enforces
the policy under FHE and transfers 0 — revealing nothing — for any request
outside policy.

Stack: Vite + React + TypeScript, [viem](https://viem.sh) for wallet/chain
interaction, [`@zama-fhe/sdk`](https://docs.zama.org/protocol/sdk) (core SDK,
viem adapter, `web()` browser relayer, `bscTestnet` chain preset) for
encryption and user-decryption. No backend, no API key: the shared Zama
testnet relayer (`https://relayer.testnet.zama.org`) needs none.

## Run

```bash
cd frontend
npm install
npm run dev        # http://localhost:5173
npm run build      # typecheck + production build into dist/
npm run preview    # serve the production build
```

Requires Node ≥ 20 and an injected EIP-1193 wallet (e.g. MetaMask) in the
browser. The app prompts to switch/add BNB Smart Chain Testnet (chain 97).

## Deploy the contract from the browser (recommended)

No private key ever needs to be exported: the ABI + creation bytecode are
bundled into the frontend (`src/contracts/blindMandateArtifact.ts`, generated
from the Hardhat artifact by `scripts/sync-artifact.mjs`).

1. Open the app and connect the **owner** wallet (it needs a little tBNB;
   the app prompts a switch to chain 97 if needed).
2. In the **Setup** section, click **Deploy BlindMandate from this wallet**
   and confirm in the wallet. The deployer pays gas and becomes the wallet
   that creates mandates as owner.
3. The deployed address (with BscScan link) is shown, saved to
   `localStorage`, and used immediately by the Owner/Agent/Merchant panels —
   reloads keep using it. "Forget stored address" disconnects it again;
   "Deploy a fresh copy" redeploys.

If `VITE_BLIND_MANDATE_ADDRESS` is set at build time it takes precedence and
the deploy button is hidden. After changing `contracts/BlindMandate.sol`,
recompile in the repo root and re-run `npm run sync-artifact` here so the
bundled bytecode matches. The deploy flow is build/type-verified only; it
has not been executed against testnet yet — the first real run is the
owner's signature.

## Configuration

Copy `.env.example` to `.env.local` and adjust:

| Variable | Default | Meaning |
|---|---|---|
| `VITE_BLIND_MANDATE_ADDRESS` | _(empty)_ | Pin a specific BlindMandate deployment on BSC testnet. Empty (default) = deploy from the browser wallet in the Setup section; the address persists in `localStorage`. When set, it takes precedence over any browser-deployed address and the deploy button is hidden. |
| `VITE_CUSDC_ADDRESS` | `0xbD875FBC6048461f703691793049Da082CeF9e78` | cUSDCMock, the ERC-7984 confidential wrapper (6 decimals), verified on BSC testnet 2026-12-16. |
| `VITE_USDC_ADDRESS` | `0xf468c93b4f9c5fc72698d0674b7c5c61ced124dc` | USDCMock underlying ERC-20 (6 decimals, permissionless `mint`). |
| `VITE_RPC_URL` | `https://bsc-testnet-rpc.publicnode.com` | BSC testnet JSON-RPC for reads and the Zama SDK. |

All values are public addresses/URLs — never put a private key in frontend env.

## Demo flow

The demo uses **three wallets** (owner, agent, merchant). The page always acts
as whichever account is currently connected, so switch accounts inside your
wallet to change roles; each panel badges whether the connected wallet matches
its role for the selected mandate. Every wallet needs a little tBNB for gas.

1. **Owner** — connect the owner wallet.
   - *Create mandate*: enter the agent's address, budget (e.g. 500), per-transaction
     cap (100), category caps (API credits / Shopping / Travel / Other) and expiry.
     All six values are encrypted client-side under one input proof
     (`sdk.encrypt`); the mandate ID is parsed from the `MandateCreated` log.
   - *Fund the pool*: mint USDCMock → approve the cUSDCMock wrapper → wrap
     (shield) into cUSDCMock → confidential-transfer an encrypted amount to the
     BlindMandate pool. Steps can run individually or as one sequence.
   - *Allowlist* the merchant address.
2. **Agent** — switch to the agent wallet. Enter mandate ID, merchant, amount
   (e.g. 40) and category; submit. Amount and category are encrypted under one
   proof; the receipt (`ebool`, ACL to owner + agent only) is decrypted after
   the transaction and shows PAID / NOT PAID. Try an amount above the
   per-transaction cap (e.g. 450): the transaction succeeds, 0 is transferred,
   and nothing on-chain reveals which limit bound it.
3. **Merchant** — switch to the merchant wallet and decrypt its cUSDC balance
   (`confidentialBalanceOf` + SDK user-decrypt). Only the merchant can do this.
4. **Owner** — switch back and decrypt the remaining budget and per-category
   remaining. Pause/unpause/revoke and failure attestation (5 attested failures
   auto-pause the mandate, bounding limit-probing) live in the Owner panel.

Amounts are entered in human units (500 = 500 cUSDC) and converted with
6 decimals. The activity log shows every transaction with a
[BscScan testnet](https://testnet.bscscan.com) link — open one to verify that
no amount, category, or policy value appears on-chain.

## How encryption/decryption is wired

Verified against the installed `@zama-fhe/sdk` 3.9.2 type definitions
(`src/lib/zama.ts`):

- `createConfig({ chains, publicClient, walletClient, ethereum, relayers })`
  from `@zama-fhe/sdk/viem`, with the `bscTestnet` preset from
  `@zama-fhe/sdk/chains` (only the RPC `network` URL is overridden) and
  `web()` from `@zama-fhe/sdk/web`.
- Encrypt: `sdk.encrypt({ values: [{ value, type: "euint64" }], contractAddress, userAddress })`
  → `{ encryptedValues, inputProof }`. All values in one call share the single
  input proof, which binds ciphertexts to (contract, sender) — so the wallet
  that encrypts must submit the transaction.
- User-decrypt: `sdk.decryption.decryptValues([{ encryptedValue, contractAddress }])`
  → record keyed by handle. The SDK obtains the EIP-712 decryption permit via a
  wallet signature when none is cached; the KMS releases a value only to an
  account holding ACL on its handle (owner for limits/remaining, owner + agent
  for the receipt, holder for token balances).

Contract calls go through viem `simulateContract` first so BlindMandate custom
errors (`NotOwner`, `NotAgent`, `MerchantNotAllowed`, `RateLimited`, …) decode
into readable messages before any gas is spent.

## Notes / unverified until deployment

- The contract is not deployed yet, so neither the browser-wallet deploy
  flow nor the full mandate/payment flow has run against BSC testnet from
  this UI; both are build/type-verified only. Token mint/wrap and balance
  decryption target the already-live cUSDCMock/USDCMock pair.
- ERC-7984 `confidentialTransfer` moves 0 instead of reverting on insufficient
  balance; if a payment receipt comes back NOT PAID unexpectedly, decrypt the
  owner's cUSDC balance and check the pool was actually funded.
- Encryption runs in the SDK's Web Worker with main-thread fallback
  (`web()` default); `vite.config.ts` excludes `@zama-fhe/sdk` from dev
  pre-bundling so its worker/WASM asset URLs stay intact.
