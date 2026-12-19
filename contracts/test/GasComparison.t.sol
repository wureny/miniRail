// SPDX-License-Identifier: MIT
pragma solidity ^0.8.31;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RailUSD} from "../src/RailUSD.sol";
import {PaymentChannel} from "../src/PaymentChannel.sol";
import {AgentWallet} from "../src/AgentWallet.sol";

/// @notice 100 paid API calls, three ways. Run with: forge test --match-contract GasComparison -vv
/// @dev    This is an in-EVM approximation: `vm.cool` resets warm storage between calls so each
///         call is priced like its own transaction. The authoritative numbers are real
///         transaction receipts, measured by `npm run agent -- bench` (saved in docs/gas-*.json).
///         Both methods agree to within a few percent.
contract GasComparisonTest is Test {
    RailUSD token;
    PaymentChannel channel;
    AgentWallet wallet;

    uint256 constant AGENT_PK = 0xA6E27;
    address agent;
    address owner = makeAddr("owner");
    address merchant = makeAddr("merchant");
    address facilitator = makeAddr("facilitator");

    uint256 constant CALLS = 100;
    uint256 constant PRICE = 0.01e6;

    function setUp() public {
        vm.warp(1_800_000_000);
        agent = vm.addr(AGENT_PK);
        token = new RailUSD();
        channel = new PaymentChannel(IERC20(address(token)));
        wallet = new AgentWallet(owner, agent, IERC20(address(token)), channel, 1_000e6);
        vm.prank(owner);
        wallet.setMerchant(merchant, true, 1_000e6);
        token.mint(address(wallet), 100e6);
        token.mint(agent, 100e6);
        token.mint(merchant, 1); // merchant balance slot already non-zero, like a real merchant
    }

    function _cool() internal {
        vm.cool(address(token));
        vm.cool(address(channel));
        vm.cool(address(wallet));
    }

    /// Baseline A: every call is its own EIP-3009 transfer (how x402's "exact" scheme settles).
    function _perCallEip3009() internal returns (uint256 total) {
        bytes32 typeHash = token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH();
        bytes32 domain = token.DOMAIN_SEPARATOR();
        uint256 validBefore = block.timestamp + 1 hours;
        for (uint256 i = 0; i < CALLS; i++) {
            bytes32 nonce = bytes32(i + 1);
            bytes32 structHash = keccak256(abi.encode(typeHash, agent, merchant, PRICE, 0, validBefore, nonce));
            (uint8 v, bytes32 r, bytes32 s) =
                vm.sign(AGENT_PK, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
            _cool();
            vm.prank(facilitator);
            token.transferWithAuthorization(agent, merchant, PRICE, 0, validBefore, nonce, v, r, s);
            total += vm.lastCallGas().gasTotalUsed;
        }
    }

    /// Baseline B: every call is an AgentWallet.pay transaction (rules checked on-chain each time).
    function _perCallWalletPay() internal returns (uint256 total) {
        for (uint256 i = 0; i < CALLS; i++) {
            _cool();
            vm.prank(agent);
            wallet.pay(merchant, PRICE);
            total += vm.lastCallGas().gasTotalUsed;
        }
    }

    /// MiniRail: open one channel, sign 100 vouchers off-chain, settle once.
    function _channel() internal returns (uint256 openGas, uint256 settleGas) {
        _cool();
        vm.prank(agent);
        uint256 id = wallet.openChannel(merchant, CALLS * PRICE, 1 hours);
        openGas = vm.lastCallGas().gasTotalUsed;

        bytes memory sig;
        for (uint256 i = 1; i <= CALLS; i++) {
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(AGENT_PK, channel.voucherDigest(id, i * PRICE));
            sig = abi.encodePacked(r, s, v);
        }

        _cool();
        vm.prank(merchant);
        channel.settle(id, CALLS * PRICE, sig);
        settleGas = vm.lastCallGas().gasTotalUsed;
    }

    function test_Gas_100Calls_ChannelVsPerCall() public {
        uint256 eip3009 = _perCallEip3009();
        uint256 walletPay = _perCallWalletPay();
        (uint256 openGas, uint256 settleGas) = _channel();
        uint256 channelTotal = openGas + settleGas;

        console.log("=== 100 paid API calls ===");
        console.log("A) EIP-3009 transfer per call : txs = 100, gas =", eip3009);
        console.log("   per call                   :", eip3009 / CALLS);
        console.log("B) AgentWallet.pay per call   : txs = 100, gas =", walletPay);
        console.log("   per call                   :", walletPay / CALLS);
        console.log("C) MiniRail channel           : txs = 2,   gas =", channelTotal);
        console.log("   open                       :", openGas);
        console.log("   settle                     :", settleGas);
        console.log("   per call                   :", channelTotal / CALLS);
        console.log("Saving vs A (percent)         :", 100 - (channelTotal * 100) / eip3009);
        console.log("Saving vs B (percent)         :", 100 - (channelTotal * 100) / walletPay);
        console.log("Break-even calls vs A         :", channelTotal / (eip3009 / CALLS) + 1);

        assertEq(token.balanceOf(merchant), 1 + 3 * CALLS * PRICE);
        // The channel must be at least 10x cheaper than paying on-chain every time.
        assertLt(channelTotal * 10, eip3009);
        assertLt(channelTotal * 10, walletPay);
    }
}
