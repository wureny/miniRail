// SPDX-License-Identifier: MIT
pragma solidity ^0.8.31;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {RailUSD} from "../src/RailUSD.sol";
import {PaymentChannel} from "../src/PaymentChannel.sol";

/// @dev Minimal ERC-1271 smart account: accepts signatures from one key.
contract SmartSigner is IERC1271 {
    address immutable key;

    constructor(address key_) {
        key = key_;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        return ECDSA.recover(hash, signature) == key ? IERC1271.isValidSignature.selector : bytes4(0xffffffff);
    }
}

contract PaymentChannelTest is Test {
    RailUSD token;
    PaymentChannel channel;

    uint256 constant AGENT_PK = 0xA6E27;
    uint256 constant MALLORY_PK = 0xBAD;
    address agent;
    address payer = makeAddr("payer");
    address merchant = makeAddr("merchant");
    address stranger = makeAddr("stranger");

    uint256 constant DEPOSIT = 1e6; // 1 RUSD
    uint256 constant PRICE = 0.01e6; // 1 cent per call
    uint256 constant DURATION = 1 hours;

    function setUp() public {
        vm.warp(1_800_000_000);
        token = new RailUSD();
        channel = new PaymentChannel(IERC20(address(token)));
        agent = vm.addr(AGENT_PK);

        token.mint(payer, 100e6);
        vm.prank(payer);
        token.approve(address(channel), type(uint256).max);
    }

    // ---------------- helpers ----------------

    function _open() internal returns (uint256 id) {
        vm.prank(payer);
        id = channel.open(merchant, agent, DEPOSIT, DURATION);
    }

    function _sign(uint256 pk, uint256 id, uint256 cumulative) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, channel.voucherDigest(id, cumulative));
        return abi.encodePacked(r, s, v);
    }

    // ---------------- open ----------------

    function test_Open_LocksDepositAndStoresChannel() public {
        vm.expectEmit(true, true, true, true);
        emit PaymentChannel.ChannelOpened(1, payer, merchant, agent, DEPOSIT, block.timestamp + DURATION);
        uint256 id = _open();

        assertEq(id, 1);
        assertEq(channel.channelCount(), 1);
        assertEq(token.balanceOf(address(channel)), DEPOSIT);
        assertEq(token.balanceOf(payer), 100e6 - DEPOSIT);

        PaymentChannel.Channel memory ch = channel.getChannel(id);
        assertEq(ch.payer, payer);
        assertEq(ch.merchant, merchant);
        assertEq(ch.signer, agent);
        assertEq(ch.deposit, DEPOSIT);
        assertEq(ch.settled, 0);
        assertEq(ch.openedAt, block.timestamp);
        assertEq(ch.expiresAt, block.timestamp + DURATION);
        assertFalse(ch.closed);
    }

    function test_Open_RejectsBadInput() public {
        vm.startPrank(payer);
        vm.expectRevert(PaymentChannel.ZeroAddress.selector);
        channel.open(address(0), agent, DEPOSIT, DURATION);
        vm.expectRevert(PaymentChannel.ZeroAddress.selector);
        channel.open(merchant, address(0), DEPOSIT, DURATION);
        vm.expectRevert(PaymentChannel.ZeroDeposit.selector);
        channel.open(merchant, agent, 0, DURATION);
        vm.expectRevert(abi.encodeWithSelector(PaymentChannel.InvalidDuration.selector, 1));
        channel.open(merchant, agent, DEPOSIT, 1);
        vm.expectRevert(abi.encodeWithSelector(PaymentChannel.InvalidDuration.selector, 31 days));
        channel.open(merchant, agent, DEPOSIT, 31 days);
        vm.expectRevert(PaymentChannel.DepositTooLarge.selector);
        channel.open(merchant, agent, uint256(type(uint96).max) + 1, DURATION);
        vm.stopPrank();
    }

    function test_Open_WithoutAllowanceReverts() public {
        token.mint(stranger, 10e6);
        vm.prank(stranger);
        vm.expectRevert();
        channel.open(merchant, agent, DEPOSIT, DURATION);
    }

    // ---------------- EIP-712 ----------------

    function test_VoucherDigestMatchesEIP712Spec() public {
        uint256 id = _open();
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("MiniRail PaymentChannel"),
                keccak256("1"),
                block.chainid,
                address(channel)
            )
        );
        bytes32 structHash =
            keccak256(abi.encode(keccak256("Voucher(uint256 channelId,uint256 cumulativeAmount)"), id, 42));
        assertEq(channel.domainSeparator(), domain);
        assertEq(channel.voucherDigest(id, 42), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    // ---------------- settle ----------------

    function test_Settle_PaysMerchant() public {
        uint256 id = _open();
        bytes memory sig = _sign(AGENT_PK, id, 30 * PRICE);

        vm.expectEmit(true, true, false, true);
        emit PaymentChannel.Settled(id, merchant, 30 * PRICE, 30 * PRICE);
        vm.prank(merchant);
        channel.settle(id, 30 * PRICE, sig);

        assertEq(token.balanceOf(merchant), 30 * PRICE);
        assertEq(channel.getChannel(id).settled, 30 * PRICE);
        assertFalse(channel.getChannel(id).closed);
    }

    function test_Settle_HundredCallsOneTransaction() public {
        uint256 id = _open();
        // The agent signs 100 vouchers off-chain; only the last one ever touches the chain.
        bytes memory lastSig;
        for (uint256 i = 1; i <= 100; i++) {
            lastSig = _sign(AGENT_PK, id, i * PRICE);
        }
        vm.prank(merchant);
        channel.settle(id, 100 * PRICE, lastSig);
        assertEq(token.balanceOf(merchant), 1e6);
    }

    function test_Settle_AnyoneCanSubmitButMoneyGoesToMerchant() public {
        uint256 id = _open();
        bytes memory sig = _sign(AGENT_PK, id, 10 * PRICE);
        vm.prank(stranger);
        channel.settle(id, 10 * PRICE, sig);
        assertEq(token.balanceOf(merchant), 10 * PRICE);
        assertEq(token.balanceOf(stranger), 0);
    }

    function test_Settle_IncrementalPaysOnlyTheDifference() public {
        uint256 id = _open();
        channel.settle(id, 10 * PRICE, _sign(AGENT_PK, id, 10 * PRICE));
        channel.settle(id, 25 * PRICE, _sign(AGENT_PK, id, 25 * PRICE));
        assertEq(token.balanceOf(merchant), 25 * PRICE); // not 35
        assertEq(channel.getChannel(id).settled, 25 * PRICE);
    }

    function test_Settle_ReplayOfSameVoucherReverts() public {
        uint256 id = _open();
        bytes memory sig = _sign(AGENT_PK, id, 10 * PRICE);
        channel.settle(id, 10 * PRICE, sig);
        vm.expectRevert(abi.encodeWithSelector(PaymentChannel.NothingToSettle.selector, 10 * PRICE, 10 * PRICE));
        channel.settle(id, 10 * PRICE, sig);
        assertEq(token.balanceOf(merchant), 10 * PRICE);
    }

    function test_Settle_OlderVoucherReverts() public {
        uint256 id = _open();
        bytes memory oldSig = _sign(AGENT_PK, id, 5 * PRICE);
        channel.settle(id, 10 * PRICE, _sign(AGENT_PK, id, 10 * PRICE));
        vm.expectRevert(abi.encodeWithSelector(PaymentChannel.NothingToSettle.selector, 5 * PRICE, 10 * PRICE));
        channel.settle(id, 5 * PRICE, oldSig);
    }

    function test_Settle_MoreThanDepositReverts() public {
        uint256 id = _open();
        bytes memory sig = _sign(AGENT_PK, id, DEPOSIT + 1);
        vm.expectRevert(abi.encodeWithSelector(PaymentChannel.ExceedsDeposit.selector, DEPOSIT + 1, DEPOSIT));
        channel.settle(id, DEPOSIT + 1, sig);
    }

    function test_Settle_WrongSignerReverts() public {
        uint256 id = _open();
        bytes memory sig = _sign(MALLORY_PK, id, 10 * PRICE);
        vm.expectRevert(PaymentChannel.InvalidVoucherSignature.selector);
        channel.settle(id, 10 * PRICE, sig);
    }

    function test_Settle_TamperedAmountReverts() public {
        uint256 id = _open();
        bytes memory sig = _sign(AGENT_PK, id, 10 * PRICE);
        vm.expectRevert(PaymentChannel.InvalidVoucherSignature.selector);
        channel.settle(id, 90 * PRICE, sig); // merchant tries to claim more than was signed
    }

    function test_Settle_VoucherFromOtherChannelReverts() public {
        uint256 id1 = _open();
        uint256 id2 = _open();
        bytes memory sigFor1 = _sign(AGENT_PK, id1, 10 * PRICE);
        vm.expectRevert(PaymentChannel.InvalidVoucherSignature.selector);
        channel.settle(id2, 10 * PRICE, sigFor1);
    }

    function test_Settle_VoucherFromOtherDeploymentReverts() public {
        // Same token, same channel id, same signer, but a different contract address:
        // the EIP-712 domain differs, so the voucher is worthless there.
        PaymentChannel other = new PaymentChannel(IERC20(address(token)));
        vm.startPrank(payer);
        token.approve(address(other), type(uint256).max);
        uint256 idOther = other.open(merchant, agent, DEPOSIT, DURATION);
        vm.stopPrank();
        uint256 id = _open();
        assertEq(id, idOther);

        bytes memory sig = _sign(AGENT_PK, id, 10 * PRICE);
        vm.expectRevert(PaymentChannel.InvalidVoucherSignature.selector);
        other.settle(idOther, 10 * PRICE, sig);
    }

    function test_Settle_VoucherFromOtherChainReverts() public {
        uint256 id = _open();
        bytes memory sig = _sign(AGENT_PK, id, 10 * PRICE);
        vm.chainId(1); // pretend the same contract lives on mainnet
        vm.expectRevert(PaymentChannel.InvalidVoucherSignature.selector);
        channel.settle(id, 10 * PRICE, sig);
    }

    function test_Settle_MalformedSignatureReverts() public {
        uint256 id = _open();
        vm.expectRevert(PaymentChannel.InvalidVoucherSignature.selector);
        channel.settle(id, 10 * PRICE, hex"1234");
    }

    function test_Settle_UnknownChannelReverts() public {
        vm.expectRevert(abi.encodeWithSelector(PaymentChannel.UnknownChannel.selector, 99));
        channel.settle(99, 1, "");
    }

    function test_Settle_StillWorksAfterExpiryUntilReclaimed() public {
        uint256 id = _open();
        bytes memory sig = _sign(AGENT_PK, id, 10 * PRICE);
        vm.warp(block.timestamp + DURATION + 1);
        channel.settle(id, 10 * PRICE, sig);
        assertEq(token.balanceOf(merchant), 10 * PRICE);
    }

    function test_Settle_AcceptsERC1271Signer() public {
        SmartSigner smart = new SmartSigner(agent);
        vm.prank(payer);
        uint256 id = channel.open(merchant, address(smart), DEPOSIT, DURATION);
        channel.settle(id, 10 * PRICE, _sign(AGENT_PK, id, 10 * PRICE));
        assertEq(token.balanceOf(merchant), 10 * PRICE);

        bytes memory badSig = _sign(MALLORY_PK, id, 20 * PRICE);
        vm.expectRevert(PaymentChannel.InvalidVoucherSignature.selector);
        channel.settle(id, 20 * PRICE, badSig);
    }

    // ---------------- close ----------------

    function test_Close_SettlesAndRefundsRemainder() public {
        uint256 id = _open();
        bytes memory sig = _sign(AGENT_PK, id, 40 * PRICE);

        vm.expectEmit(true, false, false, true);
        emit PaymentChannel.ChannelClosed(id, 40 * PRICE, DEPOSIT - 40 * PRICE);
        vm.prank(merchant);
        channel.close(id, 40 * PRICE, sig);

        assertEq(token.balanceOf(merchant), 40 * PRICE);
        assertEq(token.balanceOf(payer), 100e6 - 40 * PRICE);
        assertEq(token.balanceOf(address(channel)), 0);
        assertTrue(channel.getChannel(id).closed);
    }

    function test_Close_WithoutNewVoucherRefundsEverythingLeft() public {
        uint256 id = _open();
        channel.settle(id, 10 * PRICE, _sign(AGENT_PK, id, 10 * PRICE));
        vm.prank(merchant);
        channel.close(id, 10 * PRICE, "");
        assertEq(token.balanceOf(merchant), 10 * PRICE);
        assertEq(token.balanceOf(payer), 100e6 - 10 * PRICE);
    }

    function test_Close_OnlyMerchant() public {
        uint256 id = _open();
        bytes memory sig = _sign(AGENT_PK, id, 10 * PRICE);
        vm.prank(payer); // the payer must not be able to close early and dodge the bill
        vm.expectRevert(abi.encodeWithSelector(PaymentChannel.NotMerchant.selector, payer));
        channel.close(id, 10 * PRICE, sig);
    }

    function test_Closed_ChannelRejectsEverything() public {
        uint256 id = _open();
        vm.prank(merchant);
        channel.close(id, 0, "");

        bytes memory sig = _sign(AGENT_PK, id, 10 * PRICE);
        vm.expectRevert(abi.encodeWithSelector(PaymentChannel.ChannelIsClosed.selector, id));
        channel.settle(id, 10 * PRICE, sig);
        vm.prank(merchant);
        vm.expectRevert(abi.encodeWithSelector(PaymentChannel.ChannelIsClosed.selector, id));
        channel.close(id, 10 * PRICE, sig);
        vm.warp(block.timestamp + DURATION);
        vm.expectRevert(abi.encodeWithSelector(PaymentChannel.ChannelIsClosed.selector, id));
        channel.reclaim(id);
    }

    // ---------------- reclaim (timeout) ----------------

    function test_Reclaim_BeforeExpiryReverts() public {
        uint256 id = _open();
        uint256 expiresAt = block.timestamp + DURATION;
        vm.warp(expiresAt - 1);
        vm.prank(payer);
        vm.expectRevert(abi.encodeWithSelector(PaymentChannel.NotExpiredYet.selector, expiresAt));
        channel.reclaim(id);
    }

    function test_Reclaim_AfterExpiryRefundsFullDepositIfMerchantNeverSettled() public {
        uint256 id = _open();
        vm.warp(block.timestamp + DURATION);
        vm.expectEmit(true, false, false, true);
        emit PaymentChannel.ChannelReclaimed(id, DEPOSIT);
        vm.prank(payer);
        channel.reclaim(id);
        assertEq(token.balanceOf(payer), 100e6);
        assertTrue(channel.getChannel(id).closed);
    }

    function test_Reclaim_RefundsOnlyUnsettledPart() public {
        uint256 id = _open();
        channel.settle(id, 60 * PRICE, _sign(AGENT_PK, id, 60 * PRICE));
        vm.warp(block.timestamp + DURATION);
        vm.prank(stranger); // anyone can trigger it, the refund still goes to the payer
        channel.reclaim(id);
        assertEq(token.balanceOf(payer), 100e6 - 60 * PRICE);
        assertEq(token.balanceOf(merchant), 60 * PRICE);
        assertEq(token.balanceOf(stranger), 0);
    }

    function test_Reclaim_MerchantLosesUnsettledVouchers() public {
        // Documents the "merchant offline" risk: vouchers not settled before reclaim are lost.
        uint256 id = _open();
        bytes memory sig = _sign(AGENT_PK, id, 80 * PRICE);
        vm.warp(block.timestamp + DURATION);
        channel.reclaim(id);
        vm.expectRevert(abi.encodeWithSelector(PaymentChannel.ChannelIsClosed.selector, id));
        channel.settle(id, 80 * PRICE, sig);
        assertEq(token.balanceOf(merchant), 0);
    }

    // ---------------- views ----------------

    function test_GetChannels_ReturnsRangeAndClamps() public {
        _open();
        _open();
        _open();
        assertEq(channel.getChannels(1, 3).length, 3);
        assertEq(channel.getChannels(0, 100).length, 3);
        assertEq(channel.getChannels(2, 3).length, 2);
        assertEq(channel.getChannels(4, 9).length, 0);
        assertEq(channel.getChannels(2, 2)[0].payer, payer);
    }

    // ---------------- fuzz ----------------

    function testFuzz_SettleNeverPaysMoreThanVoucherOrDeposit(uint96 deposit, uint96 a, uint96 b) public {
        deposit = uint96(bound(deposit, 1, 50e6));
        vm.prank(payer);
        uint256 id = channel.open(merchant, agent, deposit, DURATION);

        uint256 first = bound(a, 1, deposit);
        channel.settle(id, first, _sign(AGENT_PK, id, first));
        assertEq(token.balanceOf(merchant), first);

        uint256 second = bound(b, 0, uint256(deposit) * 2);
        bytes memory sig = _sign(AGENT_PK, id, second);
        if (second <= first) {
            vm.expectRevert(abi.encodeWithSelector(PaymentChannel.NothingToSettle.selector, second, first));
            channel.settle(id, second, sig);
        } else if (second > deposit) {
            vm.expectRevert(abi.encodeWithSelector(PaymentChannel.ExceedsDeposit.selector, second, deposit));
            channel.settle(id, second, sig);
        } else {
            channel.settle(id, second, sig);
            assertEq(token.balanceOf(merchant), second);
        }

        // Whatever happened, deposit is conserved: merchant + still locked == deposit.
        uint256 settled = channel.getChannel(id).settled;
        assertEq(token.balanceOf(merchant), settled);
        assertEq(token.balanceOf(address(channel)), deposit - settled);
    }

    function testFuzz_OnlySignerKeyProducesValidVouchers(uint256 pk, uint96 amount) public {
        pk = bound(pk, 1, 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364140);
        vm.assume(pk != AGENT_PK);
        uint256 id = _open();
        uint256 cumulative = bound(amount, 1, DEPOSIT);
        bytes memory sig = _sign(pk, id, cumulative);
        vm.expectRevert(PaymentChannel.InvalidVoucherSignature.selector);
        channel.settle(id, cumulative, sig);
    }

    function testFuzz_CloseConservesFunds(uint96 cumulative) public {
        uint256 id = _open();
        uint256 amount = bound(cumulative, 0, DEPOSIT);
        bytes memory sig = _sign(AGENT_PK, id, amount);
        vm.prank(merchant);
        channel.close(id, amount, sig);
        assertEq(token.balanceOf(merchant), amount);
        assertEq(token.balanceOf(payer), 100e6 - amount);
        assertEq(token.balanceOf(address(channel)), 0);
    }
}
