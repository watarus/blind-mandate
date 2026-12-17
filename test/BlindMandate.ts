import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

const EXPIRY = 4102444800; // 2100-01-01, fits uint48

void describe('BlindMandate', async function () {
  const connection = await network.create();
  const { fhevm, viem } = connection;
  const [owner, agent, merchant, stranger] = await viem.getWalletClients();

  type Policy = {
    budget: number;
    perTxCap: number;
    categoryCaps: [number, number, number, number];
    pool: number;
  };

  const DEFAULT_POLICY: Policy = {
    budget: 500,
    perTxCap: 100,
    categoryCaps: [200, 50, 50, 50],
    pool: 500,
  };

  /** Encrypt several euint64 inputs under one shared input proof. */
  async function encrypt64s(values: number[], contractAddress: string, userAddress: string) {
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: values.map((value) => ({ type: 'euint64', value })),
      contractAddress,
      userAddress,
    });
    return { handles: encryptedValues as unknown as `0x${string}`[], inputProof };
  }

  async function decrypt64(handle: `0x${string}`, contractAddress: string, userAddress: string) {
    return fhevm.helpers.decryptUint64({ euint64: handle, contractAddress, userAddress });
  }

  /** Deploy token + mandate, fund the pool, allowlist the merchant. */
  async function setup(policy: Policy = DEFAULT_POLICY) {
    const token = await viem.deployContract('MockConfidentialToken');
    const mandate = await viem.deployContract('BlindMandate');

    if (policy.pool > 0) {
      // Owner receives test funds, then shields them into the pool with an
      // encrypted transfer (exercises the input-proof transfer path).
      await token.write.mintPlain([owner.account.address, BigInt(policy.pool)]);
      const funding = await encrypt64s([policy.pool], token.address, owner.account.address);
      await token.write.confidentialTransfer([mandate.address, funding.handles[0], funding.inputProof]);
    }

    const enc = await encrypt64s(
      [policy.budget, policy.perTxCap, ...policy.categoryCaps],
      mandate.address,
      owner.account.address,
    );
    await mandate.write.createMandate([
      agent.account.address,
      token.address,
      EXPIRY,
      enc.handles[0],
      enc.handles[1],
      [enc.handles[2], enc.handles[3], enc.handles[4], enc.handles[5]],
      enc.inputProof,
    ]);
    const mandateId = 0n;
    await mandate.write.setMerchantAllowed([mandateId, merchant.account.address, true]);

    return { token, mandate, mandateId };
  }

  async function requestPayment(
    mandate: Awaited<ReturnType<typeof setup>>['mandate'],
    mandateId: bigint,
    amount: number,
    category: number,
    payee: `0x${string}` = merchant.account.address,
    caller = agent,
  ) {
    const enc = await encrypt64s([amount, category], mandate.address, caller.account.address);
    return mandate.write.requestPayment([mandateId, payee, enc.handles[0], enc.handles[1], enc.inputProof], {
      account: caller.account,
    });
  }

  async function remaining(mandate: Awaited<ReturnType<typeof setup>>['mandate'], mandateId: bigint) {
    return decrypt64(await mandate.read.remainingOf([mandateId]), mandate.address, owner.account.address);
  }

  async function categoryRemaining(
    mandate: Awaited<ReturnType<typeof setup>>['mandate'],
    mandateId: bigint,
    category: bigint,
  ) {
    return decrypt64(
      await mandate.read.categoryRemainingOf([mandateId, category]),
      mandate.address,
      owner.account.address,
    );
  }

  async function merchantBalance(token: Awaited<ReturnType<typeof setup>>['token']) {
    return decrypt64(
      await token.read.confidentialBalanceOf([merchant.account.address]),
      token.address,
      merchant.account.address,
    );
  }

  async function receipt(mandate: Awaited<ReturnType<typeof setup>>['mandate'], mandateId: bigint) {
    return fhevm.helpers.decryptBool({
      ebool: await mandate.read.lastReceiptOf([mandateId]),
      contractAddress: mandate.address,
      userAddress: agent.account.address,
    });
  }

  void it('creates a mandate with encrypted limits the owner can decrypt', async function () {
    const { mandate, mandateId } = await setup();

    const [mOwner, mAgent, , , active, paused] = await mandate.read.mandateInfo([mandateId]);
    assert.equal((mOwner as string).toLowerCase(), owner.account.address.toLowerCase());
    assert.equal((mAgent as string).toLowerCase(), agent.account.address.toLowerCase());
    assert.equal(active, true);
    assert.equal(paused, false);
    assert.equal(await remaining(mandate, mandateId), 500n);
    assert.equal(await categoryRemaining(mandate, mandateId, 0n), 200n);
    assert.equal(await categoryRemaining(mandate, mandateId, 1n), 50n);
  });

  void it('pays the merchant in full within budget, per-tx and category caps', async function () {
    const { token, mandate, mandateId } = await setup();

    await requestPayment(mandate, mandateId, 40, 0);

    assert.equal(await merchantBalance(token), 40n);
    assert.equal(await remaining(mandate, mandateId), 460n);
    assert.equal(await categoryRemaining(mandate, mandateId, 0n), 160n);
    assert.equal(await categoryRemaining(mandate, mandateId, 1n), 50n);
    assert.equal(await receipt(mandate, mandateId), true);
  });

  void it('pays 0 and deducts nothing over the per-transaction cap', async function () {
    const { token, mandate, mandateId } = await setup();

    // 150 <= budget 500 and <= category cap 200, but > per-tx cap 100.
    await requestPayment(mandate, mandateId, 150, 0);

    assert.equal(await merchantBalance(token), 0n);
    assert.equal(await remaining(mandate, mandateId), 500n);
    assert.equal(await categoryRemaining(mandate, mandateId, 0n), 200n);
    assert.equal(await receipt(mandate, mandateId), false);
  });

  void it('pays 0 over the remaining total budget', async function () {
    const { token, mandate, mandateId } = await setup({
      budget: 90,
      perTxCap: 100,
      categoryCaps: [200, 50, 50, 50],
      pool: 500,
    });

    // 95 <= per-tx cap and category cap, but > remaining budget 90.
    await requestPayment(mandate, mandateId, 95, 0);

    assert.equal(await merchantBalance(token), 0n);
    assert.equal(await remaining(mandate, mandateId), 90n);
    assert.equal(await receipt(mandate, mandateId), false);
  });

  void it('enforces category caps independently', async function () {
    const { token, mandate, mandateId } = await setup();

    // Category 1 cap is 50; 60 must pay 0 even though budget/per-tx allow it.
    await requestPayment(mandate, mandateId, 60, 1);
    assert.equal(await merchantBalance(token), 0n);
    assert.equal(await remaining(mandate, mandateId), 500n);
    assert.equal(await receipt(mandate, mandateId), false);

    // Category 0 is unaffected and still pays.
    await requestPayment(mandate, mandateId, 40, 0);
    assert.equal(await merchantBalance(token), 40n);
    assert.equal(await remaining(mandate, mandateId), 460n);
    assert.equal(await categoryRemaining(mandate, mandateId, 1n), 50n);
    assert.equal(await receipt(mandate, mandateId), true);
  });

  void it('pays 0 for an out-of-range category index', async function () {
    const { token, mandate, mandateId } = await setup();

    await requestPayment(mandate, mandateId, 10, 7);

    assert.equal(await merchantBalance(token), 0n);
    assert.equal(await remaining(mandate, mandateId), 500n);
    assert.equal(await receipt(mandate, mandateId), false);
  });

  void it('reverts for a non-allowlisted merchant', async function () {
    const { mandate, mandateId } = await setup();

    await assert.rejects(requestPayment(mandate, mandateId, 10, 0, stranger.account.address));
  });

  void it('reverts when the caller is not the agent', async function () {
    const { mandate, mandateId } = await setup();

    await assert.rejects(requestPayment(mandate, mandateId, 10, 0, merchant.account.address, stranger));
    await assert.rejects(requestPayment(mandate, mandateId, 10, 0, merchant.account.address, owner));
  });

  void it('underfunded pool transfers 0 and consumes no budget', async function () {
    const { token, mandate, mandateId } = await setup({
      budget: 500,
      perTxCap: 100,
      categoryCaps: [200, 50, 50, 50],
      pool: 30,
    });

    // Within policy, but pool (30) < amount (40): ERC-7984 all-or-nothing
    // semantics move 0, and deduction uses the actual transferred amount.
    await requestPayment(mandate, mandateId, 40, 0);

    assert.equal(await merchantBalance(token), 0n);
    assert.equal(await remaining(mandate, mandateId), 500n);
    assert.equal(await categoryRemaining(mandate, mandateId, 0n), 200n);
    assert.equal(await receipt(mandate, mandateId), false);
  });

  void it('only the owner can decrypt the remaining budget', async function () {
    const { mandate, mandateId } = await setup();
    await requestPayment(mandate, mandateId, 40, 0);

    const handle = await mandate.read.remainingOf([mandateId]);
    assert.equal(await decrypt64(handle, mandate.address, owner.account.address), 460n);
    await assert.rejects(decrypt64(handle, mandate.address, agent.account.address));
    await assert.rejects(decrypt64(handle, mandate.address, merchant.account.address));
    await assert.rejects(decrypt64(handle, mandate.address, stranger.account.address));
  });
});
