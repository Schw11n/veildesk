// Standalone BSC testnet deployment for VeilDesk (no Hardhat runtime).
// The @fhevm/hardhat-plugin refuses chain 97, so deployment uses plain
// ethers against the compiled artifacts. Same outputs as scripts/deploy.ts:
// deployments/bscTestnet-97.json + frontend/app.js DEPLOYMENT patch.
import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import * as dotenv from "dotenv";

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(here, "..", ".env") });

const RPC = process.env.BSC_TESTNET_RPC_URL ?? "https://data-seed-prebsc-1-s1.binance.org:8545/";

function artifact(rel) {
  const d = JSON.parse(fs.readFileSync(path.join(here, "..", "artifacts", rel), "utf8"));
  return { abi: d.abi, bytecode: d.bytecode };
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== 97) throw new Error(`Expected chain 97, got ${network.chainId}`);
  const deployer = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  const balance = await provider.getBalance(deployer.address);
  console.log(`Network: bscTestnet (chainId 97)`);
  console.log(`Deployer: ${deployer.address}`);
  console.log(`Deployer balance: ${ethers.formatEther(balance)} tBNB`);
  if (balance === 0n) throw new Error("Deployer has zero balance — fund from a free faucet first.");

  const tokenArt = artifact("contracts/VeilToken.sol/VeilToken.json");
  const tokenFactory = new ethers.ContractFactory(tokenArt.abi, tokenArt.bytecode, deployer);
  const token = await tokenFactory.deploy();
  const tokenReceipt = await token.deploymentTransaction().wait();
  await token.waitForDeployment();
  const tokenAddress = await token.getAddress();
  console.log(`VeilToken deployed: ${tokenAddress} tx ${tokenReceipt.hash} gas ${tokenReceipt.gasUsed}`);

  const auctionArt = artifact("contracts/SealedAuction.sol/SealedAuction.json");
  const auctionFactory = new ethers.ContractFactory(auctionArt.abi, auctionArt.bytecode, deployer);
  const auction = await auctionFactory.deploy(tokenAddress);
  const auctionReceipt = await auction.deploymentTransaction().wait();
  await auction.waitForDeployment();
  const auctionAddress = await auction.getAddress();
  console.log(`SealedAuction deployed: ${auctionAddress} tx ${auctionReceipt.hash} gas ${auctionReceipt.gasUsed}`);

  const record = {
    network: "bscTestnet",
    chainId: 97,
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    contracts: {
      VeilToken: { address: tokenAddress, txHash: tokenReceipt.hash },
      SealedAuction: { address: auctionAddress, txHash: auctionReceipt.hash },
    },
    zamaBscTestnet: {
      acl: "0x9Adac873Ae2f737AF011f0778305Cff0B220ac36",
      fhevmExecutor: "0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08",
      kmsVerifier: "0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB",
      relayerUrl: "https://relayer.testnet.zama.org",
    },
  };

  const outDir = path.join(here, "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, "bscTestnet-97.json");
  fs.writeFileSync(outFile, JSON.stringify(record, null, 2));
  console.log(`Deployment record: ${outFile}`);

  const appJs = path.join(here, "..", "frontend", "app.js");
  if (fs.existsSync(appJs)) {
    let src = fs.readFileSync(appJs, "utf8");
    src = src.replace(/token:\s*"[^"]*"/, `token: "${tokenAddress}"`);
    src = src.replace(/auction:\s*"[^"]*"/, `auction: "${auctionAddress}"`);
    fs.writeFileSync(appJs, src);
    console.log("frontend/app.js DEPLOYMENT patched.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
