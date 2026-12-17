// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @dev Minimal ERC-7984 surface BlindMandate needs. Defined locally so the
/// skeleton has no dependency beyond fhevm-solidity (already in the template).
/// Signatures match OpenZeppelin confidential-contracts IERC7984 (v0.3.0):
/// confidentialTransfer returns the amount actually transferred (0 if the
/// sender balance is insufficient; it does not revert on insufficient funds).
interface IConfidentialToken {
    function confidentialTransfer(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 transferred);

    function confidentialBalanceOf(address account) external view returns (euint64);
}

/// @title BlindMandate
/// @notice Confidential spending-policy wallet for AI agents.
/// @dev The owner sets an encrypted total budget, per-transaction cap and
/// per-category caps. The agent submits encrypted payment requests. The
/// contract checks the policy under FHE and pays the merchant from its
/// confidential-token pool only if the request is within policy; otherwise
/// it transfers 0. Limits, amounts and remaining budget are never revealed
/// on-chain: the owner can decrypt the remaining budget, the merchant can
/// decrypt what it received, and the agent only learns success/failure via
/// the receipt handle it is granted ACL on.
///
/// NOTE: Season 6 MVP contract. Deployed to BSC testnet at
/// 0x140606e903a3c0c6d9bd2dcc4e7bf73ec8a5960d and rehearsed end to end
/// against the official cUSDCMock (see README.md and deployment.json).
/// Category is an encrypted index into a fixed set of 4 category caps.
contract BlindMandate is ZamaBscConfig {
    uint256 public constant CATEGORY_COUNT = 4;

    struct Mandate {
        address owner;
        address agent;
        address token;
        uint48 expiry;
        bool active;
        bool paused;
        uint256 nonce;
        uint256 requestsToday;
        uint256 failures;
        uint256 windowStart;
        euint64 remaining;
        euint64 perTxCap;
        euint64[CATEGORY_COUNT] categoryRemaining;
        ebool lastReceipt;
    }

    uint256 public nextMandateId;
    mapping(uint256 => Mandate) private _mandates;
    /// @dev Public merchant allowlist per mandate. Addresses/timing are public
    /// metadata by design; amounts and limits are not.
    mapping(uint256 => mapping(address => bool)) public merchantAllowed;

    uint256 public constant MAX_REQUESTS_PER_DAY = 20;
    uint256 public constant MAX_FAILURES = 5;

    event MandateCreated(uint256 indexed mandateId, address indexed owner, address indexed agent, address token, uint48 expiry);
    event MerchantAllowlistUpdated(uint256 indexed mandateId, address indexed merchant, bool allowed);
    event PaymentRequested(uint256 indexed mandateId, address indexed merchant, uint256 nonce);
    event MandatePaused(uint256 indexed mandateId, bool paused);
    event MandateRevoked(uint256 indexed mandateId);

    error NotOwner();
    error NotAgent();
    error MandateInactive();
    error MandateExpired();
    error MerchantNotAllowed();
    error RateLimited();
    error TooManyFailures();

    /// @notice Create a mandate with encrypted policy limits.
    /// @dev All encrypted inputs come from one encrypted-input bundle sharing
    /// `inputProof` (verified locally via the SDK's encryptValues). The owner
    /// must separately fund this
    /// contract's confidential-token pool (shield + confidentialTransfer to
    /// this contract) for payments to actually move funds.
    function createMandate(
        address agent,
        address token,
        uint48 expiry,
        externalEuint64 budget,
        externalEuint64 perTxCap,
        externalEuint64[CATEGORY_COUNT] calldata categoryCaps,
        bytes calldata inputProof
    ) external returns (uint256 mandateId) {
        mandateId = nextMandateId++;
        Mandate storage m = _mandates[mandateId];
        m.owner = msg.sender;
        m.agent = agent;
        m.token = token;
        m.expiry = expiry;
        m.active = true;
        m.windowStart = block.timestamp;

        m.remaining = FHE.fromExternal(budget, inputProof);
        m.perTxCap = FHE.fromExternal(perTxCap, inputProof);
        FHE.allowThis(m.remaining);
        FHE.allow(m.remaining, msg.sender);
        FHE.allowThis(m.perTxCap);
        FHE.allow(m.perTxCap, msg.sender);

        for (uint256 i = 0; i < CATEGORY_COUNT; i++) {
            m.categoryRemaining[i] = FHE.fromExternal(categoryCaps[i], inputProof);
            FHE.allowThis(m.categoryRemaining[i]);
            FHE.allow(m.categoryRemaining[i], msg.sender);
        }

        emit MandateCreated(mandateId, msg.sender, agent, token, expiry);
    }

    function setMerchantAllowed(uint256 mandateId, address merchant, bool allowed) external {
        Mandate storage m = _mandates[mandateId];
        if (msg.sender != m.owner) revert NotOwner();
        merchantAllowed[mandateId][merchant] = allowed;
        emit MerchantAllowlistUpdated(mandateId, merchant, allowed);
    }

    /// @notice Agent requests a payment. Pays `amount` to `merchant` iff it is
    /// within the per-transaction cap, the total remaining budget and the
    /// encrypted category's remaining cap; otherwise transfers 0.
    /// @dev Never reverts for policy reasons (that would leak which check
    /// failed and encrypted booleans cannot drive require() anyway). Plaintext
    /// guards (agent identity, expiry, allowlist, rate limit) do revert.
    function requestPayment(
        uint256 mandateId,
        address merchant,
        externalEuint64 encryptedAmount,
        externalEuint64 encryptedCategory,
        bytes calldata inputProof
    ) external returns (ebool receipt) {
        Mandate storage m = _mandates[mandateId];
        if (msg.sender != m.agent) revert NotAgent();
        if (!m.active || m.paused) revert MandateInactive();
        if (block.timestamp > m.expiry) revert MandateExpired();
        if (!merchantAllowed[mandateId][merchant]) revert MerchantNotAllowed();
        if (m.failures >= MAX_FAILURES) revert TooManyFailures();

        if (block.timestamp >= m.windowStart + 1 days) {
            m.windowStart = block.timestamp;
            m.requestsToday = 0;
        }
        if (m.requestsToday >= MAX_REQUESTS_PER_DAY) revert RateLimited();
        m.requestsToday++;
        m.nonce++;

        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 category = FHE.fromExternal(encryptedCategory, inputProof);

        // Select the encrypted category's remaining cap without revealing it.
        euint64 categoryRemaining = FHE.asEuint64(0);
        for (uint256 i = 0; i < CATEGORY_COUNT; i++) {
            categoryRemaining = FHE.select(
                FHE.eq(category, uint64(i)),
                m.categoryRemaining[i],
                categoryRemaining
            );
        }

        ebool withinPolicy = FHE.and(
            FHE.le(amount, m.perTxCap),
            FHE.and(FHE.le(amount, m.remaining), FHE.le(amount, categoryRemaining))
        );
        euint64 pay = FHE.select(withinPolicy, amount, FHE.asEuint64(0));

        // Hand the computed handle to the token contract for this tx only.
        FHE.allowTransient(pay, m.token);
        euint64 transferred = IConfidentialToken(m.token).confidentialTransfer(
            merchant,
            FHE.toExternal(pay),
            ""
        );

        // Deduct what actually moved (0 on policy failure or empty pool),
        // so an underfunded pool never consumes budget.
        m.remaining = FHE.sub(m.remaining, transferred);
        FHE.allowThis(m.remaining);
        FHE.allow(m.remaining, m.owner);
        for (uint256 i = 0; i < CATEGORY_COUNT; i++) {
            euint64 debit = FHE.select(FHE.eq(category, uint64(i)), transferred, FHE.asEuint64(0));
            m.categoryRemaining[i] = FHE.sub(m.categoryRemaining[i], debit);
            FHE.allowThis(m.categoryRemaining[i]);
            FHE.allow(m.categoryRemaining[i], m.owner);
        }

        // Receipt: success iff the full requested amount moved. ACL goes to
        // owner and agent only; this 1-bit oracle is bounded by the failure
        // budget and daily rate limit above.
        receipt = FHE.and(withinPolicy, FHE.eq(transferred, amount));
        FHE.allowThis(receipt);
        FHE.allow(receipt, m.owner);
        FHE.allow(receipt, m.agent);
        m.lastReceipt = receipt;

        emit PaymentRequested(mandateId, merchant, m.nonce);
    }

    /// @notice Owner records that the last request failed off-chain (merchant
    /// reported non-payment), counting toward the probing failure budget.
    /// @dev Skeleton simplification: the failure counter cannot be incremented
    /// from the encrypted receipt on-chain without decrypting it, so the
    /// owner (who can decrypt the receipt) attests failures. Stretch: public
    /// decryption of the receipt with a KMS proof checked on-chain.
    function attestFailure(uint256 mandateId) external {
        Mandate storage m = _mandates[mandateId];
        if (msg.sender != m.owner) revert NotOwner();
        m.failures++;
        if (m.failures >= MAX_FAILURES) {
            m.paused = true;
            emit MandatePaused(mandateId, true);
        }
    }

    function setPaused(uint256 mandateId, bool paused) external {
        Mandate storage m = _mandates[mandateId];
        if (msg.sender != m.owner) revert NotOwner();
        m.paused = paused;
        if (!paused) m.failures = 0;
        emit MandatePaused(mandateId, paused);
    }

    function revokeMandate(uint256 mandateId) external {
        Mandate storage m = _mandates[mandateId];
        if (msg.sender != m.owner) revert NotOwner();
        m.active = false;
        emit MandateRevoked(mandateId);
    }

    // --- Handle getters (decryption is gated by ACL, not by these views) ---

    function remainingOf(uint256 mandateId) external view returns (euint64) {
        return _mandates[mandateId].remaining;
    }

    function categoryRemainingOf(uint256 mandateId, uint256 category) external view returns (euint64) {
        return _mandates[mandateId].categoryRemaining[category];
    }

    function lastReceiptOf(uint256 mandateId) external view returns (ebool) {
        return _mandates[mandateId].lastReceipt;
    }

    function mandateInfo(uint256 mandateId)
        external
        view
        returns (address owner, address agent, address token, uint48 expiry, bool active, bool paused, uint256 nonce)
    {
        Mandate storage m = _mandates[mandateId];
        return (m.owner, m.agent, m.token, m.expiry, m.active, m.paused, m.nonce);
    }
}
