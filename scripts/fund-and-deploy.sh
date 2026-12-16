#!/usr/bin/env bash
# One-command BSC testnet deployment for VeilDesk.
# Prerequisite: the deployer address in .env (DEPLOYER_PRIVATE_KEY) holds
# free faucet tBNB. Faucets (any one is enough, 0.3 tBNB covers everything):
#   - https://www.bnbchain.org/en/testnet-faucet  (official)
#   - https://faucet.quicknode.com/binance-smart-chain/bnb-testnet
#   - https://faucet.chainstack.com/bsc-testnet-faucet
# Then run:  ./scripts/fund-and-deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  echo "Missing .env — create one with DEPLOYER_PRIVATE_KEY (testnet-only key) first."
  exit 1
fi

echo "==> Compiling contracts"
npx hardhat compile

echo "==> Deploying to BSC testnet (chain 97)"
npx hardhat run scripts/deploy.ts --network bscTestnet

echo "==> Running end-to-end confidentiality proof on BSC testnet"
npx ts-node scripts/e2e-testnet.ts

echo "==> Done. See deployments/bscTestnet-97.json and docs/confidentiality-proof.md"
