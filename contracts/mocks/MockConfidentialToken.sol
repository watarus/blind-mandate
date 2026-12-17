// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title MockConfidentialToken
/// @notice Minimal ERC-7984-style confidential token for BlindMandate local tests.
/// @dev Mirrors the OpenZeppelin ERC7984 semantics BlindMandate relies on:
/// `confidentialTransfer` returns the amount actually transferred, moves 0
/// (all-or-nothing) instead of reverting when the sender balance is
/// insufficient, and grants ACL on the transferred handle to sender and
/// recipient. Balances are encrypted; each holder can decrypt its own.
/// `mintPlain` is a test-only faucet (plaintext amount) and must never ship
/// in a real token.
contract MockConfidentialToken is ZamaBscConfig {
    mapping(address => euint64) private _balances;

    event ConfidentialTransfer(address indexed from, address indexed to);

    /// @notice Test-only faucet: credit `to` with a plaintext `amount`.
    function mintPlain(address to, uint64 amount) external {
        euint64 credited = FHE.asEuint64(amount);
        _balances[to] = FHE.add(_balanceOrZero(to), credited);
        FHE.allowThis(_balances[to]);
        FHE.allow(_balances[to], to);
    }

    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    /// @notice Transfer an encrypted amount; returns what actually moved.
    /// @dev Accepts both user-encrypted inputs (with input proof) and
    /// computed handles passed via `FHE.toExternal` with an empty proof and
    /// transient ACL granted to this contract, as BlindMandate does.
    function confidentialTransfer(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 transferred) {
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 fromBalance = _balanceOrZero(msg.sender);

        // All-or-nothing, no revert on insufficient balance (ERC-7984).
        ebool sufficient = FHE.le(amount, fromBalance);
        transferred = FHE.select(sufficient, amount, FHE.asEuint64(0));

        _balances[msg.sender] = FHE.sub(fromBalance, transferred);
        FHE.allowThis(_balances[msg.sender]);
        FHE.allow(_balances[msg.sender], msg.sender);

        _balances[to] = FHE.add(_balanceOrZero(to), transferred);
        FHE.allowThis(_balances[to]);
        FHE.allow(_balances[to], to);

        // Sender (e.g. BlindMandate, to deduct actuals) and recipient can
        // decrypt the transferred amount; nobody else can.
        FHE.allowThis(transferred);
        FHE.allow(transferred, msg.sender);
        FHE.allow(transferred, to);

        emit ConfidentialTransfer(msg.sender, to);
    }

    function _balanceOrZero(address account) internal returns (euint64) {
        euint64 balance = _balances[account];
        if (!FHE.isInitialized(balance)) {
            balance = FHE.asEuint64(0);
        }
        return balance;
    }
}
