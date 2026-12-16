import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * Deploys VeilToken + SealedAuction to the selected network.
 * BSC testnet (chain 97) is the hackathon target; the deployer key must
 * hold only free faucet tBNB. Writes deployments/<network>.json and
 * patches frontend/app.js DEPLOYMENT addresses.
 */
async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  console.log(`Network: ${network.name} (chainId ${network.chainId})`);
  console.log(`Deployer: ${deployer.address}`);
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(`Deployer balance: ${ethers.formatEther(balance)} (testnet units)`);
  if (balance === 0n) {
    throw new Error(
      "Deployer has zero balance. Fund it from a free BSC testnet faucet first, e.g. https://testnet.bnbchain.org/faucet-smart",
    );
  }

  const Token = await ethers.getContractFactory("VeilToken");
  const token = await Token.deploy();
  const tokenReceipt = await token.deploymentTransaction()?.wait();
  await token.waitForDeployment();
  const tokenAddress = await token.getAddress();
  console.log(`VeilToken deployed: ${tokenAddress} tx ${tokenReceipt?.hash}`);

  const Auction = await ethers.getContractFactory("SealedAuction");
  const auction = await Auction.deploy(tokenAddress);
  const auctionReceipt = await auction.deploymentTransaction()?.wait();
  await auction.waitForDeployment();
  const auctionAddress = await auction.getAddress();
  console.log(`SealedAuction deployed: ${auctionAddress} tx ${auctionReceipt?.hash}`);

  const record = {
    network: network.name,
    chainId: Number(network.chainId),
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    contracts: {
      VeilToken: { address: tokenAddress, txHash: tokenReceipt?.hash },
      SealedAuction: { address: auctionAddress, txHash: auctionReceipt?.hash },
    },
    zamaBscTestnet: {
      acl: "0x9Adac873Ae2f737AF011f0778305Cff0B220ac36",
      fhevmExecutor: "0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08",
      kmsVerifier: "0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB",
      relayerUrl: "https://relayer.testnet.zama.org",
    },
  };

  const outDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${network.name}-${network.chainId}.json`);
  fs.writeFileSync(outFile, JSON.stringify(record, null, 2));
  console.log(`Deployment record: ${outFile}`);

  // Patch the frontend config so the demo points at the live contracts.
  const appJs = path.join(__dirname, "..", "frontend", "app.js");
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
