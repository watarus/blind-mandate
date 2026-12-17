# Blind Mandate — Design & Feasibility Spike

Zama Developer Program Mainnet Season 6 (BNB Privacy Hackathon, Zama track).
Submissions close **2027-01-15**. Target chain: BNB Smart Chain testnet (chain ID 97).

## 1. Pitch

Blind Mandate is a confidential spending-policy wallet for AI agents: an owner gives an
agent a mandate — an encrypted total budget, per-transaction cap, and per-category caps —
and the agent can pay allowlisted merchants in a confidential token, but neither the agent,
the merchant, nor the public can learn the limits, the amounts, or how much budget remains.
The contract enforces the policy under FHE: a request inside policy pays in full, a request
outside policy transfers 0 and reveals nothing about which limit it hit. It is "give your
AI agent a credit card" without giving it — or the chain — your bank statement, and it only
works because the policy itself is encrypted: with public limits, merchants and agents
would price and probe against them, and the owner's whole spending envelope would be
public metadata.

## 2. Actors

| Actor                 | Role                                                              | Trust                                                                  |
| --------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Owner                 | Sets policy, funds the pool, allowlists merchants, pauses/revokes | Trusted; only party who can decrypt limits/remaining                   |
| Agent                 | AI agent (own keypair) submitting encrypted payment requests      | Semi-trusted: may be prompt-injected or curious; must not learn limits |
| Merchant              | Allowlisted payee; fulfills off-chain after payment               | Untrusted; knows its own sale price, may collude with agent            |
| BlindMandate contract | Holds confidential-token pool, enforces policy under FHE          | Trusted code; custody of pool is the main risk                         |
| Confidential token    | ERC-7984 token (cUSDCMock on BSC testnet for the demo)            | Zama/OZ reference behavior                                             |
| Public observer       | Sees addresses, timing, frequency, allowlist                      | Must learn no amounts/limits/categories                                |

## 3. Encrypted vs public state

| Value                                                  | Type                          | Visibility                                                            |
| ------------------------------------------------------ | ----------------------------- | --------------------------------------------------------------------- |
| Total budget / remaining                               | `euint64`                     | Encrypted; owner decrypts                                             |
| Per-transaction cap                                    | `euint64`                     | Encrypted; owner decrypts                                             |
| Category caps / remaining (×4)                         | `euint64`                     | Encrypted; owner decrypts                                             |
| Payment amount (request)                               | `externalEuint64` → `euint64` | Encrypted; agent knows what it asked, merchant knows what it received |
| Payment category index                                 | `externalEuint64` → `euint64` | Encrypted; public/merchant do not learn category from chain           |
| Policy decision / receipt                              | `ebool`                       | Encrypted; owner + agent decrypt (1-bit success oracle, bounded — §7) |
| Transferred amount                                     | `euint64` (returned by token) | Encrypted; ACL to contract + merchant (token grants it), not agent    |
| Pool token balance                                     | `euint64` in token            | Encrypted; ACL to BlindMandate contract                               |
| Owner / agent / merchant / token addresses             | `address`                     | Public                                                                |
| Merchant allowlist                                     | `mapping(address => bool)`    | Public                                                                |
| Expiry, active/paused, nonce, request/failure counters | plaintext                     | Public                                                                |
| Timing / frequency of requests                         | block metadata                | Public                                                                |

## 4. Contract interface (skeleton: `contracts/BlindMandate.sol`)

Base: `ZamaBscConfig` from `@fhevm/solidity/config/ZamaConfig.sol` (see §9a).
Token access via a locally defined minimal `IConfidentialToken` (no extra dependency).

```solidity
createMandate(agent, token, expiry,
              externalEuint64 budget, externalEuint64 perTxCap,
              externalEuint64[4] categoryCaps, bytes inputProof) returns (uint256 mandateId)
setMerchantAllowed(mandateId, merchant, allowed)          // owner only
requestPayment(mandateId, merchant,
               externalEuint64 amount, externalEuint64 category,
               bytes inputProof) returns (ebool receipt)  // agent only
attestFailure(mandateId)                                   // owner only, probing budget
setPaused(mandateId, paused) / revokeMandate(mandateId)    // owner only
remainingOf / categoryRemainingOf / lastReceiptOf          // handle getters, ACL-gated decryption
mandateInfo / merchantAllowed                              // public metadata
```

Encrypted types: `euint64` for all amounts/caps/category (matches ERC-7984 amounts),
`ebool` for the policy decision/receipt, `externalEuint64` + input proof for inputs.

## 5. Payment flow

Setup:

1. Owner shields test USDC → cUSDCMock and `confidentialTransfer`s funds to BlindMandate
   (the pool). Funding amount is encrypted; observers see only that a transfer happened.
2. Owner calls `createMandate` with encrypted budget / per-tx cap / 4 category caps,
   agent address, token, expiry. Contract `allowThis` + `allow(owner)` on every stored handle.
3. Owner allowlists merchant addresses.

Payment: 4. Agent encrypts (amount, category) client-side for the BlindMandate contract and calls
`requestPayment`. Plaintext guards revert: caller is the agent, mandate active/unpaused/
unexpired, merchant allowlisted, daily request cap and failure budget not exhausted. 5. Contract imports inputs with `FHE.fromExternal`, selects the encrypted category's
remaining cap via a `select(eq(category, i), …)` chain (category never revealed), and
computes `withinPolicy = amount ≤ perTxCap ∧ amount ≤ remaining ∧ amount ≤ categoryRemaining`
with `FHE.le` / `FHE.and` — all `ebool`, no branching on encrypted values. 6. `pay = FHE.select(withinPolicy, amount, 0)`. Contract grants the token transient ACL
(`FHE.allowTransient(pay, token)`) and calls
`token.confidentialTransfer(merchant, FHE.toExternal(pay), "")`.
The token moves `pay` in full or 0 if the pool balance is insufficient, and returns the
amount actually transferred. 7. Contract deducts the **actual transferred** amount (not the requested amount) from total
remaining and from the selected category only (`select(eq(category,i), transferred, 0)`
per category), re-granting `allowThis` + `allow(owner)` on the new handles. An
underfunded pool therefore never consumes budget, and a rejected request changes no
encrypted state that anyone can observe. 8. Receipt `ebool = withinPolicy ∧ (transferred == amount)` is stored with ACL to owner and
agent. Merchant decrypts its received amount / new balance via the token's ACL grants.
Event emitted carries only mandateId, merchant, nonce — no amount, no success flag.

## 6. ACL / decryption permissions per value

| Handle                                           | BlindMandate (compute)          | Owner (decrypt) | Agent (decrypt)            | Merchant (decrypt)            | Token (compute)  | Public |
| ------------------------------------------------ | ------------------------------- | --------------- | -------------------------- | ----------------------------- | ---------------- | ------ |
| Budget remaining, per-tx cap, category remaining | `allowThis`                     | ✅ `allow`      | ❌                         | ❌                            | ❌               | ❌     |
| Requested amount / category (in-flight)          | transient (FHE op result)       | ❌              | knows plaintext it created | ❌                            | ❌               | ❌     |
| `pay` (selected amount)                          | transient                       | ❌              | ❌                         | ❌                            | `allowTransient` | ❌     |
| Transferred amount                               | ✅ (token grants `allow(from)`) | ❌*             | ❌                         | ✅ (token grants `allow(to)`) | `allowThis`      | ❌     |
| Receipt `ebool`                                  | `allowThis`                     | ✅              | ✅                         | ❌                            | ❌               | ❌     |
| Pool balance (in token)                          | ✅ (token grants `allow(to)`)   | ❌*             | ❌                         | ❌                            | `allowThis`      | ❌     |

\* Stretch: owner-facing view that re-grants ACL on transferred/pool handles to the owner
for an audit dashboard (contract is allowed on them, so it can `FHE.allow(handle, owner)`).
Never grant the agent ACL on caps, remaining, or transferred — that would hand it the
limits the product exists to hide. Nothing is `makePubliclyDecryptable`.

## 7. Leakage & threat analysis

**Probing / binary search of limits.** The receipt is a 1-bit oracle: an agent that can
submit arbitrary amounts can binary-search a cap in ~log2(range) requests. This is the
core attack and the design bounds it rather than pretending it away:

- Merchant allowlist: probes must pay a real allowlisted merchant (or a colluding one).
- Failure budget: after `MAX_FAILURES` (5) owner-attested failures the mandate auto-pauses;
  each probe that overshoots burns budget, capping information gain per mandate lifetime
  segment. Owner resets by unpausing.
- Daily request cap (`MAX_REQUESTS_PER_DAY` = 20) bounds probe rate even for successful
  micro-payments that map the remaining budget by draining it.
- Successful probes cost real money (they pay the merchant), unlike free view-function oracles.
- Stretch mitigations: coarse/rounded caps in the UI, per-merchant velocity caps,
  merchant-signed invoices (amount commitment + nonce + expiry) so the agent cannot invent
  amounts, and randomized receipt delay. Invoice binding is the principled fix; allowlist +
  budgets are the MVP bound. State this honestly in the submission — judges reward a
  confidentiality design that names its oracle.

**Metadata leakage.** Addresses, allowlist, timing, frequency, gas payer, and mandate
existence are public (inherent to the Zama Protocol on a public chain). Category and
amounts are hidden, which removes the most sensitive fields. Stretch: relayer/paymaster
for the agent's gas, batched/dummy requests. Out of MVP scope; documented as known limit.

**Merchant collusion.** Merchant learns its own received amount (unavoidable — it knows its
price) and can tell the agent whether payment landed, duplicating the receipt oracle.
Merchant + agent together can drain up to the caps through fake sales; that is bounded by
the caps themselves and by owner revocation/audit, same as a corporate card. Merchant
cannot learn caps, remaining, category, or other merchants' amounts.

**Replay.** Encrypted inputs are bound to (contract, sender) by the input proof, so a
captured request cannot be re-submitted by another account; the agent re-submitting its
own request is just a new payment, counted against caps/rate limits, with a public nonce
incrementing per request. Stretch: merchant invoice IDs with a used-invoice registry to
make each payment single-purpose.

**Underfunded pool / accounting drift.** Policy remaining and pool balance are separate
encrypted values; if pool < approved amount the token transfers 0, receipt is false, and no
budget is deducted (deduction uses actual transferred). UX must show owner both remaining
budget and pool balance (stretch ACL view above) and warn when pool < remaining.

**Custody.** Pool model means BlindMandate holds funds; a contract bug risks the pool.
Mitigations: minimal contract, no admin withdrawal in MVP (owner withdraw = stretch with
encrypted amount), tests before testnet deploy. Alternative considered: ERC-7984 operator
pull (`owner.setOperator(BlindMandate, until, encryptedLimit)` +
`confidentialTransferFrom(owner, merchant, …)`) avoids custody and the token enforces an
encrypted allowance itself — but that allowance is a single total, so BlindMandate's value
is precisely the multi-dimensional policy (per-tx, per-category, agent identity, allowlist,
velocity) on top. Operator-pull is the mainnet-readiness path; pool is simpler to demo.

**Failure-counter trust.** The skeleton's `attestFailure` relies on the owner attesting
failures (the encrypted receipt cannot increment a plaintext counter). A lazy owner weakens
the probing bound. Stretch: make the receipt publicly decryptable and verify a KMS
decryption proof on-chain (`FHE.checkSignatures`) to increment automatically — at the cost
of making success/failure public, which is itself metadata. Decide before freeze.

## 8. MVP scope vs stretch

MVP (freeze by 2027-01-05):

- `BlindMandate` contract as sketched: create, allowlist, requestPayment, pause/revoke,
  failure attestation, handle getters. 4 encrypted categories.
- Local Hardhat tests: within-policy pays full; over per-tx cap pays 0; over category cap
  pays 0; over total pays 0; non-agent/expired/non-allowlisted revert; remaining decrypts
  for owner only; agent cannot decrypt caps/remaining.
- Deploy to BSC testnet (97) with cUSDCMock; owner/agent/merchant demo wallets.
- Frontend (single page, three role panels): owner creates mandate + funds pool +
  decrypts remaining; agent submits payment; merchant decrypts received. BscScan links
  showing no amounts.
- Docs (this file → README), 3-min video, X thread.

Stretch (only if MVP is frozen early):

- Merchant-signed invoices; owner audit view (transferred/pool ACL re-grant); owner
  withdraw; operator-pull funding mode; automatic failure counting via public-decryption
  proof; more categories / per-merchant caps; relayer gas abstraction.

## 9. Feasibility spike — verified facts

(a) **Config base contract for BSC testnet: `ZamaBscConfig`** (not `ZamaEthereumConfig`).
`@fhevm/solidity/config/ZamaConfig.sol` exports `ZamaEthereumConfig` (1/11155111/31337),
`ZamaPolygonConfig` (137/80002/31337), `ZamaBscConfig` (56/**97**/31337), and
`ZamaMultiChainConfig` (all). The config constructor resolves host-contract addresses from
`block.chainid`; unsupported chains revert `ZamaProtocolUnsupported`.
Source: https://docs.zama.org/protocol/solidity-guides/confidential-smart-contracts/configure.md

(b) **FHE comparison + select APIs.** Comparisons `lt/gt/le/ge/eq/ne/min/max` return `ebool`;
direct `if`/`require` on encrypted booleans is not possible — `FHE.select(cond, a, b)`
emulates branching without revealing the branch. Confirmed in code: OpenZeppelin's ERC7984
uses `FHE.select(FHE.le(amount, limit), amount, FHE.asEuint64(0))` and FHESafeMath uses
`FHE.ge`, `FHE.eq(delta, 0)`, `FHE.asEbool(true)`, `FHE.and` pattern equivalents.
Sources: https://docs.zama.org/protocol (FHE library overview);
https://github.com/OpenZeppelin/openzeppelin-confidential-contracts
(`contracts/token/ERC7984/ERC7984.sol`, `contracts/utils/FHESafeMath.sol`, read 2026-12-16).

(c) **ERC-7984 conditional transfer.** `confidentialTransfer(to, externalEuint64, inputProof)`
**returns the encrypted amount actually transferred**; insufficient balance moves 0 rather
than reverting (all-or-nothing via `FHESafeMath.tryDecrease` + `select(success, amount, 0)`).
An existing computed handle is passed as `externalEuint64` with an **empty input proof**
after granting the token transient ACL: `FHE.allowTransient(amount, address(token));
token.transfer(to, FHE.toExternal(amount), "")` (docs ACL page; OZ also ships
`HandleHelper.toExternal`). Token grants ACL on `transferred` to sender and recipient, and
transient ACL to a distinct operator. **Operator model:** `setOperator(operator, until,
externalEuint64 limit, proof)` — time-bounded, encrypted spending allowance consumed by
transfers; exceeding it moves nothing; `~bytes32(0)` limit = unlimited. Holder and operator
get ACL on the (remaining) limit. Decimals recommended 6.
Sources: OZ `contracts/interfaces/IERC7984.sol`, `contracts/token/ERC7984/ERC7984.sol`;
https://docs.zama.org/protocol/solidity-guides/confidential-smart-contracts/acl.md

(d) **BSC testnet addresses** (from the Season 6 page's BSC Testnet links; BscScan itself
returned 403 to the fetcher, but all three were verified by read-only RPC calls on
2026-12-16 — see §9g):

- Confidential token registry: `0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43`
- cUSDCMock: `0xbD875FBC6048461f703691793049Da082CeF9e78`
- USDCMock: `0xf468c93b4f9c5fc72698d0674b7c5c61ced124dc`
- Zama host contracts on BSC testnet (ACL `0x9Adac873Ae2f737AF011f0778305Cff0B220ac36`,
  FHEVMExecutor `0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08`,
  InputVerifier `0xDd378841F0125656b97818d9d371e1027Df4c424`,
  KMSVerifier `0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB`) — handled by `ZamaBscConfig`,
  listed for reference. Relayer (testnet group): https://relayer.testnet.zama.org
  Sources: https://www.zama.org/post/zama-developer-program-mainnet-season-6-build-confidential-finance-on-bnb-chain ;
  https://docs.zama.org/protocol/solidity-guides/foundry/reference/chains-and-rpc.md

(e) **SDK chain preset:** `bscTestnet` (chain ID 97) exported from `@zama-fhe/sdk/chains`;
presets carry contract addresses + relayer URL; the shared testnet relayer needs **no API
key**. Frontend uses `@zama-fhe/sdk` (+ `@zama-fhe/react-sdk` if React) with `web()` relayer.
Source: https://raw.githubusercontent.com/zama-ai/sdk/main/docs/gitbook/src/guides/configuration.md ;
https://docs.zama.org/protocol/sdk

(f) **Hardhat vs Foundry:** Choose **Hardhat**. Official template `zama-ai/fhevm-hardhat-template`
is Hardhat 3 + Viem + `@fhevm/hardhat-plugin-v3`, Node ≥22.23.4 (local Node v24 OK),
`@fhevm/solidity ^0.14.9`, Solidity 0.8.27 profile; local FHE mock via the plugin for tests.
Template ships Sepolia network config only — add a `bscTestnet` network (chainId 97, RPC +
keystore credentials) for deployment; plugin encryption/decryption works on dev networks
only, testnet flows go through the SDK/relayer. Foundry template exists but no `forge` is
installed locally, and the frontend is TypeScript anyway.
Source: https://github.com/zama-ai/fhevm-hardhat-template (README + package.json + hardhat.config.ts, read 2026-12-16)

(g) **On-chain verification via public RPC (2026-12-16, read-only).** Endpoint
`https://bsc-testnet-rpc.publicnode.com` answered `eth_chainId`=97 and block height;
the official seed `https://data-seed-prebsc-1-s1.bnbchain.org:8545` also answered
chainId 97 (blastapi public endpoint errored). Findings:

- **cUSDCMock** `0xbD875FBC6048461f703691793049Da082CeF9e78` is an EIP-1967 proxy
  (impl `0xc2200ccdb8900a7678f0223528536332c2496795`). `name()`="Confidential USDC
  (Mock)", `symbol()`="cUSDCMock", `decimals()`=6, `underlying()`=USDCMock address,
  `rate()`=1, `supportsInterface(0x01ffc9a7)`=true, `confidentialTotalSupply()` and
  `confidentialBalanceOf(address)` return handles, plain `totalSupply()` reverts.
  Implementation bytecode contains selectors for: `confidentialTransfer(address,bytes32,bytes)`
  and `(address,bytes32)`, `confidentialTransferFrom` (both forms),
  `setOperator(address,uint48)` — note: **no** encrypted-limit
  `setOperator(address,uint48,bytes32,bytes)` selector, so this deployment's operator
  model differs from the OZ version read in §9c — `isOperator`, `wrap(address,uint256)`,
  `unwrap(address,address,bytes32,bytes)`, `finalizeUnwrap(bytes32,uint64,bytes)`,
  `paused()`, `owner()`. Simulating `wrap` from an unfunded address reverted as expected
  (no underlying balance/allowance); the wrap path itself is not yet exercised.
- **USDCMock** `0xf468c93b4f9c5fc72698d0674b7c5c61ced124dc` is a plain ERC-20
  (name "USD Coin (Mock)", symbol USDCMock, 6 decimals, totalSupply ≈ 11,532,270).
  **`mint(address,uint256)` is permissionless**: `eth_call` simulation from an arbitrary
  address succeeded. So test funds = mint USDCMock → approve wrapper →
  `wrap(to, amount)` → cUSDCMock. No faucet needed for tokens; only tBNB for gas.
- **Registry** `0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43` (proxy, impl
  `0x611a232746b0fe918f11cb25864d26b18800204c`): `getConfidentialTokenAddress(USDCMock)`
  = (true, cUSDCMock), `getTokenAddress(cUSDCMock)` = (true, USDCMock),
  `isConfidentialTokenValid(cUSDCMock)` = true, and
  `getTokenConfidentialTokenPairs()` returns exactly that one valid pair. The pair is
  official/registered, not a lookalike.
- Not yet verified on-chain at that point: ACL grants, relayer user-decryption, and
  gas costs. **Resolved by the live rehearsal later on 2026-12-16** — see §10
  "Testnet rehearsal".

**Unverified / to verify at build time:**

- ~~Whether one input proof covers multiple encrypted inputs~~ — resolved locally
  2026-12-16: yes, single proof via `encryptValues` (§10).
- ~~`FHE.eq`/`FHE.toExternal` exact names~~ — resolved: skeleton compiles against
  `@fhevm/solidity` 0.14.9 and tests pass (§10).
- How to obtain test USDCMock/cUSDCMock: **resolved** (§9g) — permissionless
  `USDCMock.mint`, then approve + `cUSDCMock.wrap(to, amount)`. tBNB for gas remains:
  BNB Chain's official faucet gives 0.3 tBNB/day but the receiving wallet must hold
  0.002 BNB on BSC mainnet (anti-bot check) — a fresh demo wallet cannot claim
  directly; alternatives in BNB Chain docs are the official Discord/Telegram bot
  (also up to 0.3/day) and third-party faucets (QuickNode, Chainstack). Practical
  path: claim to a wallet that already holds mainnet BNB, then forward tBNB to the
  demo wallets, or use the Discord/Telegram route.
  Source: https://docs.bnbchain.org/bnb-smart-chain/developers/faucet/
- HCU/gas cost of the category select chains (8 `eq`+`select` per payment) on BSC testnet.
- Exact submission deadline: resolved 2026-12-16 — BNB Chain's hackathon post says
  submissions close **2027-01-15 23:59 UTC** (= 2027-01-16 08:59 JST); judging ends
  2027-01-22 23:59 UTC. Source:
  https://www.bnbchain.org/en/blog/introducing-the-bnb-chain-privacy-hackathon-with-65-000-in-base-prizes
- ~~cUSDCMock implements the ERC7984 interface~~ — largely resolved by RPC (§9g):
  ERC-7984 surface + wrapper functions present, registry-valid pair; ACL grant details
  and live transfer behavior still need a funded wallet to confirm.

## 10. Scaffold status

The official Hardhat template was cloned into this directory and read (package.json,
hardhat.config.ts, contracts/FHECounter.sol), and `contracts/BlindMandate.sol` was written
against the verified APIs above. With explicit user approval on 2026-12-16, `npm install`
(251 packages) and `npm run compile` were run: after fixing one NatSpec comment that
contained a stray `@fhevm` tag, **both Solidity files compile cleanly with solc 0.8.27**,
which verifies the FHE API names used in the skeleton. `npm test` also passes (3 template
FHECounter tests; no BlindMandate tests exist yet). Nothing was deployed, no keys/wallets
created, no hackathon registration made.

Local BlindMandate tests were added 2026-12-16 (`test/BlindMandate.ts`, 10 tests, plus
`contracts/mocks/MockConfidentialToken.sol`, a minimal ERC-7984-style mock with encrypted
balances, all-or-nothing `confidentialTransfer` returning the actual transferred amount,
and a test-only plaintext faucet). All 13 tests pass (10 BlindMandate + 3 template) and
`npm run build:ts` is clean. Covered: mandate creation with owner-decryptable limits;
within-policy payment pays the merchant exactly and deducts total + category remaining;
over per-tx cap, over total remaining, and over category cap each pay 0 and deduct
nothing (category caps independent — another category still pays); out-of-range category
index pays 0; non-allowlisted merchant and non-agent callers revert; underfunded pool
(pool 30 < amount 40) transfers 0 per ERC-7984 all-or-nothing semantics and consumes no
budget; only the owner can decrypt remaining — agent/merchant/stranger decryption is
rejected by the local plugin's ACL enforcement, and the agent can decrypt the receipt.
No contract bugs were exposed; `BlindMandate.sol` needed no changes. Two §9 unknowns are
now resolved locally: one input proof does cover multiple encrypted inputs
(`fhevm.client.encryptValues` bundles budget + per-tx cap + 4 category caps, and
amount + category, under a single proof), and the computed-handle handoff
(`FHE.allowTransient` + `FHE.toExternal` + empty proof) works against the mock token.
Still unverifiable locally: that cUSDCMock on BSC testnet behaves identically to the
mock (interface, ACL grants, all-or-nothing), HCU/gas costs of the category select
chains on testnet, relayer/SDK decryption flows off the local cleartext plugin, and
test-token/tBNB acquisition. No deployment, keys, registration, or spending.

Testnet wiring added 2026-12-16 (evening): `bscTestnet` network in
`hardhat.config.ts` (chainId 97, default public RPC verified in §9g, deployer key via
`BSC_TESTNET_PRIVATE_KEY` Hardhat keystore variable), Ignition modules
`ignition/modules/BlindMandate.ts` (testnet) and `BlindMandateWithMock.ts` (local),
`.env.example` with variable names + verified token addresses, npm scripts
`deploy:bsc-testnet` / `deploy:blind-mandate:localhost`. Compile, `build:ts`, and all
13 tests still pass with the new network config. Frontend app built in `frontend/`
(Vite 8 + React 19 + TS, viem, `@zama-fhe/sdk` 3.9.2 core + viem adapter with the
`bscTestnet` preset; Owner/Agent/Merchant panels, wallet connect + chain-97 switch,
mint→approve→wrap→fund flow, encrypted mandate creation/payment, SDK user-decryption
of remaining/receipt/balance, graceful not-deployed state when
`VITE_BLIND_MANDATE_ADDRESS` is empty). SDK API names were verified against the
installed package's type definitions (`sdk.encrypt({values, contractAddress,
userAddress})`, `sdk.decryption.decryptValues([...])`); `npm run build` passes
(re-verified independently). Runtime encrypt/decrypt against the live relayer is
**not yet executed** — no wallet and no deployed contract. Still no deployment, keys,
registration, or spending — those need the user's wallet + tBNB + approval.

**Testnet deployment + rehearsal (2026-12-16, later that day).** Three demo wallets
were funded with 0.0005 tBNB each from a faucet and BlindMandate was deployed to BSC
testnet at `0x140606e903a3c0c6d9bd2dcc4e7bf73ec8a5960d`
(tx `0xecdf00f58c0fe9753d9206ffb5a6a1b74240ef4cbc99c14a6b69579654bff227`).
`scripts/rehearsal.mjs` then ran the full flow from Node (`@zama-fhe/sdk` Node
transport `node()` instead of the browser `web()` worker; same
`sdk.encrypt`/`sdk.decryption.decryptValues` APIs, private-key viem wallet clients,
RPC `https://bsc-testnet-dataseed.bnbchain.org` after the publicnode endpoint timed
out once; explicit 0.1 gwei gas price). Policy: budget 500, per-tx cap 100, category
caps [200, 200, 100, 0] cUSDC (base units on-chain, 6 decimals), mandateId 0.

| Step | Tx | Gas used |
| --- | --- | --- |
| mint 1000 USDCMock | `0x27d9d4be2dd9b23fcee38800b50a4a478251ff556d0719597fb7e3b660e18cc5` | 52,575 |
| approve | `0x5ef2839d2e52e750820bf5cf6df5857d44ddbaeb813116c56f1a975ac3345425` | 46,892 |
| wrap 1000 → cUSDC | `0x67baefa2b43f2e2bb465a2863d727bbbf250947233b6edeeaa10c57e5a696405` | 374,961 |
| createMandate | `0x3b3059e2104f05c0980e243d280a6bea9a3f67ffa24840f2fc41b85da597c0b9` | 1,003,811 |
| allowlist merchant | `0x31503e8efaf5274810b46d9c7e1ef51043c5e1b3cd5fb86cd2a7bf88e30551b4` | 49,085 |
| fund pool 500 | `0xad8f9e259b80234f506870f5ecc4a95e229a21a3e59a6558414f2e97f4136b2f` | 581,902 |
| agent pays 40 (cat 0) | `0xb9676a66922ffc34b7221bc8bba9af85ae87e3349806a0a6400087ab5ea6bf41` | 1,733,915 |
| agent tries 150 (over cap) | `0x30f5c0a85c03463415ae44a185c3a4d07f10486d1aa48fcd4eb9b6af80e06d0b` | 1,657,214 |

Decrypted via the live relayer, all as expected: owner remaining **460**, category 0
remaining **160**, agent receipts **true** (40) / **false** (150), merchant cUSDC
balance **40**, owner cUSDC balance **500**. This confirms on the real cUSDCMock:
wrap + recipient ACL, pool funding by `confidentialTransfer`, conditional payout
(0 on policy failure, no deduction), and ACL-gated user-decryption for all three
roles. Gas totals @ 0.1 gwei: owner 2,109,226 gas (balance 0.0002532705 →
0.0000423479 tBNB), agent 3,391,129 gas (0.0005 → 0.0001608871), merchant 0
(decryption is off-chain signing only). `requestPayment` ≈1.66–1.73M gas is the
dominant cost — demo wallets need topping up before filming (one more 0.3 tBNB
faucet claim covers many runs). Note: the SDK Node transport keeps the process
alive after completion; the script exits explicitly. Machine-readable record:
`deployment.json` (`rehearsal` field). Still unverified: the browser `web()`
transport path with a connected wallet (same APIs, proven from Node).

## 11. Demo script (3-minute video)

0:00–0:25 — Problem: "Your AI agent can shop for you, but today that means handing it a
card with a public limit — or no limit. Merchants can see your budget; the chain sees
every amount."
0:25–0:55 — Owner panel: create mandate (budget 500, per-tx 100, categories: API credits /
shopping / travel / other — values typed, then shown encrypted on BscScan: handles only).
Fund pool with cUSDC. Allowlist a merchant.
0:55–1:35 — Agent panel: agent buys API credits for 40 → merchant panel decrypts +40,
owner remaining decrypts to 460. Show the BscScan tx: addresses and timing, no amount,
no category.
1:35–2:15 — Attack: agent (prompt-injected) tries 450 to the same merchant → receipt
false, merchant receives 0, remaining still 460, and the chain does not reveal whether it
hit the per-tx cap, category cap, or total. Agent tries probing amounts → failure budget
pauses the mandate; owner unpauses.
2:15–2:45 — Why FHE: policy enforced on encrypted state; public limits would be priced
against and probed for free. Architecture one-slide: ZamaBscConfig, ERC-7984 pool,
select-based conditional payout, ACL table.
2:45–3:00 — Close: live on BSC testnet, repo + demo links, mainnet path (operator-pull,
merchant-signed invoices).

## 12. Milestone plan

- Dec 16–22: approve toolchain run; compile skeleton; fix API drift; local tests for the
  five policy cases. Attend Zama workshop Dec 22 11:00 CET (19:00 JST) with questions:
  multi-input proof, cUSDCMock faucet/wrap, HCU costs.
- Dec 23–28: contract hardening (events, getters, owner audit view if cheap), test suite
  green locally; frontend skeleton with three role panels against local mock.
- Dec 29–Jan 4: deploy to BSC testnet, fund demo wallets, frontend against testnet +
  `bscTestnet` SDK preset, end-to-end demo rehearsal.
- **Jan 5: MVP freeze.** Tag release; only bugfixes after.
- Jan 6–9: user traveling (Guam) — no planned work; demo must already be live.
- Jan 10–12: video, X thread, README/docs polish, HackQuest submission draft.
- Jan 13: submit (buffer). Jan 15: deadline.

## 13. Open questions

1. ~~Approve running the cloned template toolchain~~ — approved 2026-12-16; compile +
   tests green.
2. HackQuest account + GitHub repo (public?) for submission; who registers?
3. ~~Demo wallets + tBNB~~ — resolved 2026-12-16: three demo wallets funded from a
   faucet, contract deployed, rehearsal passed (§10). Balances are now low
   (owner ≈0.000042, agent ≈0.000161 tBNB); top up before filming.
4. X account for the required thread (account creation was still pending as of Dec 16).
5. Frontend hosting for the live demo site (Vercel/etc.) and domain.
6. Failure counting: owner-attested (private, trust-based) vs public-decryption proof
   (automatic, leaks success/failure publicly)?
7. Solo or team? Category names for the demo (API credits / shopping / travel / other)?
8. Name check: "Blind Mandate" vs alternatives; any prior-season submission for the
   bonus pool eligibility?
