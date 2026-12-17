import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

/**
 * Deploys BlindMandate only. The contract takes no constructor arguments
 * (ZamaBscConfig resolves host contracts from block.chainid: 56/97/31337).
 * The confidential token is chosen per-mandate in createMandate, so no token
 * deployment is needed on BSC testnet — use the verified cUSDCMock wrapper
 * 0xbD875FBC6048461f703691793049Da082CeF9e78 (see DESIGN.md section 9).
 *
 * Deploy (after storing the deployer key in the Hardhat keystore):
 *   npx hardhat keystore set BSC_TESTNET_PRIVATE_KEY
 *   npm run deploy:bsc-testnet
 */
export default buildModule('BlindMandateModule', (m) => {
  const blindMandate = m.contract('BlindMandate');

  return { blindMandate };
});
