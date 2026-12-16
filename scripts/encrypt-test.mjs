// Minimal encrypt probe: one euint64 via @zama-fhe/sdk, verbose timing.
import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import * as dotenv from "dotenv";
import { createConfig } from "@zama-fhe/sdk/ethers";
import { ZamaSDK } from "@zama-fhe/sdk";
import { node } from "@zama-fhe/sdk/node";
import { bscTestnet } from "@zama-fhe/sdk/chains";

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(here, "..", ".env") });
const RPC = process.env.BSC_TESTNET_RPC_URL ?? "https://data-seed-prebsc-1-s1.binance.org:8545/";

const t0 = Date.now();
const ts = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

async function main() {
  const dep = JSON.parse(fs.readFileSync(path.join(here, "..", "deployments", "bscTestnet-97.json"), "utf8"));
  const provider = new ethers.JsonRpcProvider(RPC);
  const deployer = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  console.log(ts(), "creating config");
  const config = createConfig({
    chains: [{ ...bscTestnet, network: RPC }],
    signer: deployer,
    relayers: { [bscTestnet.id]: node() },
  });
  const sdk = new ZamaSDK(config);
  console.log(ts(), "sdk ready; encrypting one euint64");
  const res = await sdk.encrypt({
    values: [{ value: 5000000000n, type: "euint64" }],
    contractAddress: dep.contracts.VeilToken.address,
    userAddress: deployer.address,
  });
  console.log(ts(), "encrypt done");
  console.log("handle:", res.encryptedValues[0]);
  console.log("proof bytes:", (res.inputProof.length - 2) / 2);
}

main().catch((err) => {
  console.error(ts(), "FAILED:", err?.message ?? err);
  process.exitCode = 1;
});
