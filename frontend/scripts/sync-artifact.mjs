#!/usr/bin/env node
/**
 * Copy the compiled BlindMandate ABI + creation bytecode from the Hardhat
 * artifacts into a frontend source file, so the browser bundle is
 * self-contained and the user can deploy the contract directly from their
 * browser wallet (no private key export into Hardhat keystore).
 *
 * Usage (from frontend/):  npm run sync-artifact
 * Prerequisite:            npm run compile   (in the repo root)
 *
 * The generated file is committed to the repo; re-run this script whenever
 * contracts/BlindMandate.sol changes.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const frontendDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const artifactPath = join(
  frontendDir,
  "..",
  "artifacts",
  "contracts",
  "BlindMandate.sol",
  "BlindMandate.json",
);
const outPath = join(frontendDir, "src", "contracts", "blindMandateArtifact.ts");

let artifact;
try {
  artifact = JSON.parse(readFileSync(artifactPath, "utf8"));
} catch {
  console.error(
    `Could not read ${artifactPath}\n` +
      "Compile the contracts first:  npm run compile   (in the repo root)",
  );
  process.exit(1);
}

const { abi, bytecode, linkReferences } = artifact;

if (!Array.isArray(abi) || abi.length === 0) {
  console.error("Artifact ABI is missing or empty — refusing to generate.");
  process.exit(1);
}
if (typeof bytecode !== "string" || !/^0x[0-9a-fA-F]+$/.test(bytecode)) {
  console.error("Artifact bytecode is not plain hex — refusing to generate.");
  process.exit(1);
}
if (linkReferences && Object.keys(linkReferences).length > 0) {
  console.error(
    "Artifact has library link references; browser deployment would need " +
      "linking first. Refusing to generate an unlinkable bundle.",
  );
  process.exit(1);
}

const banner = `/**
 * GENERATED FILE — do not edit by hand.
 *
 * BlindMandate ABI + creation bytecode, copied from the Hardhat artifact
 * (artifacts/contracts/BlindMandate.sol/BlindMandate.json) by
 * frontend/scripts/sync-artifact.mjs so the demo can deploy the contract
 * directly from the user's browser wallet. Re-run \`npm run sync-artifact\`
 * in frontend/ after recompiling the contract.
 */`;

const contents =
  `${banner}\n\n` +
  `import type { Abi, Hex } from "viem";\n\n` +
  `export const blindMandateDeployAbi = ${JSON.stringify(abi, null, 2)} as const satisfies Abi;\n\n` +
  `export const blindMandateBytecode: Hex =\n  "${bytecode}";\n`;

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, contents);
console.log(
  `Wrote ${outPath} (${abi.length} ABI entries, ${(bytecode.length - 2) / 2} bytes of creation bytecode).`,
);
