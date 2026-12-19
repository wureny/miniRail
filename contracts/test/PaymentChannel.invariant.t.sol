// SPDX-License-Identifier: MIT
pragma solidity ^0.8.31;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RailUSD} from "../src/RailUSD.sol";
import {PaymentChannel} from "../src/PaymentChannel.sol";

/// @dev Random actor that opens, settles, closes and reclaims channels in any order,
///      with valid and invalid vouchers, while time moves forward.
contract ChannelHandler is Test {
    RailUSD public token;
    PaymentChannel public channel;

    uint256 constant SIGNER_PK = 0xA6E27;
    address public signer;
    address public payer = makeAddr("payer");
    address public merchant = makeAddr("merchant");

    uint256 public totalDeposited;
    uint256 public settleCalls;

    constructor(RailUSD token_, PaymentChannel channel_) {
        token = token_;
        channel = channel_;
        signer = vm.addr(SIGNER_PK);
        vm.prank(payer);
        token.approve(address(channel), type(uint256).max);
    }

    function _sig(uint256 id, uint256 amount) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, channel.voucherDigest(id, amount));
        return abi.encodePacked(r, s, v);
    }

    function _pick(uint256 seed) internal view returns (uint256) {
        uint256 n = channel.channelCount();
        return n == 0 ? 0 : bound(seed, 1, n);
    }

    function open(uint96 deposit, uint32 duration) external {
        deposit = uint96(bound(deposit, 1, 100e6));
        duration = uint32(bound(duration, 10 minutes, 30 days));
        token.mint(payer, deposit);
        vm.prank(payer);
        channel.open(merchant, signer, deposit, duration);
        totalDeposited += deposit;
    }

    function settle(uint256 seed, uint96 amount) external {
        uint256 id = _pick(seed);
        if (id == 0) return;
        // Amount is unconstrained on purpose: may be stale, zero, or above the deposit.
        bytes memory sig = _sig(id, amount);
        try channel.settle(id, amount, sig) {
            settleCalls++;
        } catch {}
    }

    function close(uint256 seed, uint96 amount) external {
        uint256 id = _pick(seed);
        if (id == 0) return;
        bytes memory sig = _sig(id, amount);
        vm.prank(merchant);
        try channel.close(id, amount, sig) {} catch {}
    }

    function reclaim(uint256 seed) external {
        uint256 id = _pick(seed);
        if (id == 0) return;
        try channel.reclaim(id) {} catch {}
    }

    function warp(uint32 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 3 days));
    }
}

contract PaymentChannelInvariantTest is Test {
    RailUSD token;
    PaymentChannel channel;
    ChannelHandler handler;

    function setUp() public {
        vm.warp(1_800_000_000);
        token = new RailUSD();
        channel = new PaymentChannel(IERC20(address(token)));
        handler = new ChannelHandler(token, channel);
        targetContract(address(handler));
    }

    /// The contract holds exactly the unspent deposits of open channels: never less
    /// (solvent) and never more (nothing stuck).
    function invariant_ContractBalanceEqualsOpenUnspentDeposits() public view {
        uint256 n = channel.channelCount();
        uint256 locked;
        for (uint256 id = 1; id <= n; id++) {
            PaymentChannel.Channel memory ch = channel.getChannel(id);
            assertLe(ch.settled, ch.deposit);
            if (!ch.closed) locked += ch.deposit - ch.settled;
        }
        assertEq(token.balanceOf(address(channel)), locked);
    }

    /// No money is created or destroyed: every deposited token is with the merchant,
    /// back with the payer, or still locked.
    function invariant_DepositsAreConserved() public view {
        uint256 total =
            token.balanceOf(handler.merchant()) + token.balanceOf(handler.payer()) + token.balanceOf(address(channel));
        assertEq(total, handler.totalDeposited());
    }

    /// The merchant never receives more than the sum of what channels record as settled.
    function invariant_MerchantPaidEqualsSettled() public view {
        uint256 n = channel.channelCount();
        uint256 settled;
        for (uint256 id = 1; id <= n; id++) {
            settled += channel.getChannel(id).settled;
        }
        assertEq(token.balanceOf(handler.merchant()), settled);
    }
}
