import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

/**
 * Local-dev only: deploys the mock ERC-7984 token alongside BlindMandate so
 * the full flow can be exercised on a local Hardhat node without testnet.
 * Do NOT use the mock on BSC testnet — use the real cUSDCMock wrapper there.
 *
 *   npm run chain
 *   npx hardhat ignition deploy --network localhost ignition/modules/BlindMandateWithMock.ts
 */
export default buildModule('BlindMandateWithMockModule', (m) => {
  const mockToken = m.contract('MockConfidentialToken');
  const blindMandate = m.contract('BlindMandate');

  return { mockToken, blindMandate };
});
