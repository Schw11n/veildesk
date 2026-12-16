// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE} from "@fhevm/solidity/lib/FHE.sol";
import {CoprocessorConfig} from "@fhevm/solidity/lib/Impl.sol";
import {ZamaConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title VeilConfig
/// @notice Resolves the Zama Protocol coprocessor configuration for the
///         chains VeilDesk supports. BNB Smart Chain testnet (chain id 97)
///         addresses are the official Zama Protocol deployment published in
///         the Zama documentation ("Chains and RPC" reference). All other
///         supported chains delegate to the upstream ZamaConfig library
///         (Ethereum, Sepolia, local Hardhat mock).
library VeilConfig {
    /// @notice Official Zama Protocol addresses on BNB Smart Chain testnet.
    /// @dev Source: https://docs.zama.org/protocol/solidity-guides/foundry/reference/chains-and-rpc
    function getBscTestnetConfig() internal pure returns (CoprocessorConfig memory) {
        return
            CoprocessorConfig({
                ACLAddress: 0x9Adac873Ae2f737AF011f0778305Cff0B220ac36,
                CoprocessorAddress: 0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08,
                KMSVerifierAddress: 0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB
            });
    }

    function getConfig() internal view returns (CoprocessorConfig memory) {
        if (block.chainid == 97) {
            return getBscTestnetConfig();
        }
        return ZamaConfig.getEthereumCoprocessorConfig();
    }

    function setCoprocessor() internal {
        FHE.setCoprocessor(getConfig());
    }
}
