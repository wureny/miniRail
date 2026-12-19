// SPDX-License-Identifier: MIT
pragma solidity ^0.8.31;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RailUSD} from "../src/RailUSD.sol";
import {PaymentChannel} from "../src/PaymentChannel.sol";
import {AgentWallet} from "../src/AgentWallet.sol";

/// @notice Deploys RailUSD, PaymentChannel and one AgentWallet, then sets up the demo:
///         merchant on the allowlist, wallet funded, daily budget and cap configured.
/// @dev    Reads from the environment (never from the command line, so keys stay out of shell history):
///           DEPLOYER_PRIVATE_KEY  owner of the AgentWallet, pays for deployment
///           AGENT_ADDRESS         address of the agent key
///           MERCHANT_ADDRESS      address that receives payments
///         Use `npm run deploy:local` / `npm run deploy:sepolia`, which set these for you.
contract Deploy is Script {
    uint256 constant DAILY_BUDGET = 5e6; // 5 RUSD per day
    uint256 constant MERCHANT_CAP = 3e6; // 3 RUSD per day to the demo merchant
    uint256 constant WALLET_FUNDING = 20e6; // 20 RUSD in the agent wallet
    uint256 constant OWNER_FUNDING = 1_000e6; // owner keeps 1,000 RUSD to demo "fund with permit"
    uint256 constant AGENT_EOA_FUNDING = 5e6; // only used by the per-call baseline benchmark

    function run() external {
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address agent = vm.envAddress("AGENT_ADDRESS");
        address merchant = vm.envAddress("MERCHANT_ADDRESS");
        address owner = vm.addr(deployerKey);

        vm.startBroadcast(deployerKey);
        RailUSD token = new RailUSD();
        PaymentChannel channel = new PaymentChannel(IERC20(address(token)));
        AgentWallet wallet = new AgentWallet(owner, agent, IERC20(address(token)), channel, DAILY_BUDGET);

        wallet.setMerchant(merchant, true, MERCHANT_CAP);
        token.mint(address(wallet), WALLET_FUNDING);
        token.mint(owner, OWNER_FUNDING);
        token.mint(agent, AGENT_EOA_FUNDING);
        vm.stopBroadcast();

        console.log("RailUSD        ", address(token));
        console.log("PaymentChannel ", address(channel));
        console.log("AgentWallet    ", address(wallet));

        string memory key = "deployment";
        vm.serializeUint(key, "chainId", block.chainid);
        vm.serializeUint(key, "deployBlock", block.number);
        vm.serializeAddress(key, "railUSD", address(token));
        vm.serializeAddress(key, "paymentChannel", address(channel));
        vm.serializeAddress(key, "agentWallet", address(wallet));
        vm.serializeAddress(key, "owner", owner);
        vm.serializeAddress(key, "agent", agent);
        string memory json = vm.serializeAddress(key, "merchant", merchant);
        vm.writeJson(json, string.concat("../deployments/", vm.toString(block.chainid), ".json"));
    }
}
