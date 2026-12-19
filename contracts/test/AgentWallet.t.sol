// SPDX-License-Identifier: MIT
pragma solidity ^0.8.31;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RailUSD} from "../src/RailUSD.sol";
import {PaymentChannel} from "../src/PaymentChannel.sol";
import {AgentWallet} from "../src/AgentWallet.sol";

contract AgentWalletTest is Test {
    RailUSD token;
    PaymentChannel channel;
    AgentWallet wallet;

    uint256 constant OWNER_PK = 0x0B0E;
    uint256 constant AGENT_PK = 0xA6E27;
    address owner;
    address agent;
    address merchant = makeAddr("merchant");
    address merchant2 = makeAddr("merchant2");
    address stranger = makeAddr("stranger");

    uint256 constant DAILY_BUDGET = 5e6; // 5 RUSD per day
    uint256 constant MERCHANT_CAP = 3e6; // 3 RUSD per merchant per day
    uint256 constant DURATION = 1 hours;

    bytes32 constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    function setUp() public {
        vm.warp(1_800_000_000);
        owner = vm.addr(OWNER_PK);
        agent = vm.addr(AGENT_PK);

        token = new RailUSD();
        channel = new PaymentChannel(IERC20(address(token)));
        wallet = new AgentWallet(owner, agent, IERC20(address(token)), channel, DAILY_BUDGET);

        token.mint(owner, 1_000e6);
        token.mint(address(wallet), 100e6);

        vm.startPrank(owner);
        wallet.setMerchant(merchant, true, MERCHANT_CAP);
        wallet.setMerchant(merchant2, true, MERCHANT_CAP);
        vm.stopPrank();
    }

    function _voucher(uint256 pk, uint256 id, uint256 cumulative) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, channel.voucherDigest(id, cumulative));
        return abi.encodePacked(r, s, v);
    }

    function _permit(uint256 pk, address from, uint256 amount, uint256 deadline)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        bytes32 structHash =
            keccak256(abi.encode(PERMIT_TYPEHASH, from, address(wallet), amount, token.nonces(from), deadline));
        return vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash)));
    }

    // ---------------- construction ----------------

    function test_InitialState() public view {
        assertEq(wallet.owner(), owner);
        assertEq(wallet.agent(), agent);
        assertEq(address(wallet.token()), address(token));
        assertEq(address(wallet.channel()), address(channel));
        assertEq(wallet.dailyBudget(), DAILY_BUDGET);
        assertFalse(wallet.paused());
        assertEq(wallet.balance(), 100e6);
        assertEq(wallet.remainingToday(), DAILY_BUDGET);
    }

    function test_Constructor_RejectsZeroAddresses() public {
        vm.expectRevert(AgentWallet.ZeroAddress.selector);
        new AgentWallet(address(0), agent, IERC20(address(token)), channel, 1);
        vm.expectRevert(AgentWallet.ZeroAddress.selector);
        new AgentWallet(owner, agent, IERC20(address(0)), channel, 1);
        vm.expectRevert(AgentWallet.ZeroAddress.selector);
        new AgentWallet(owner, agent, IERC20(address(token)), PaymentChannel(address(0)), 1);
    }

    // ---------------- funding ----------------

    function test_FundWithPermit_OneTransactionNoApprove() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _permit(OWNER_PK, owner, 50e6, deadline);

        assertEq(token.allowance(owner, address(wallet)), 0);
        vm.expectEmit(true, false, false, true);
        emit AgentWallet.Funded(owner, 50e6);
        vm.prank(owner);
        wallet.fundWithPermit(50e6, deadline, v, r, s);

        assertEq(wallet.balance(), 150e6);
        assertEq(token.balanceOf(owner), 950e6);
        assertEq(token.allowance(owner, address(wallet)), 0);
    }

    function test_FundWithPermit_SurvivesPermitFrontRun() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _permit(OWNER_PK, owner, 50e6, deadline);

        // An attacker copies the signature from the mempool and calls permit first.
        vm.prank(stranger);
        token.permit(owner, address(wallet), 50e6, deadline, v, r, s);

        vm.prank(owner);
        wallet.fundWithPermit(50e6, deadline, v, r, s); // still works
        assertEq(wallet.balance(), 150e6);
    }

    function test_FundWithPermit_BadSignatureReverts() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _permit(AGENT_PK, owner, 50e6, deadline); // wrong key
        vm.prank(owner);
        vm.expectRevert();
        wallet.fundWithPermit(50e6, deadline, v, r, s);
    }

    function test_Fund_WithAllowance() public {
        vm.startPrank(owner);
        token.approve(address(wallet), 10e6);
        wallet.fund(10e6);
        vm.stopPrank();
        assertEq(wallet.balance(), 110e6);
    }

    function test_Fund_ZeroAmountReverts() public {
        vm.expectRevert(AgentWallet.ZeroAmount.selector);
        wallet.fund(0);
        vm.expectRevert(AgentWallet.ZeroAmount.selector);
        wallet.fundWithPermit(0, block.timestamp, 0, 0, 0);
    }

    function test_Withdraw_OnlyOwner() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentWallet.NotOwner.selector, agent));
        wallet.withdraw(agent, 100e6);

        vm.prank(owner);
        wallet.withdraw(owner, 100e6);
        assertEq(wallet.balance(), 0);
        assertEq(token.balanceOf(owner), 1_100e6);
    }

    // ---------------- access control ----------------

    function test_OwnerFunctions_RejectAgentAndStrangers() public {
        address[2] memory callers = [agent, stranger];
        for (uint256 i = 0; i < callers.length; i++) {
            address c = callers[i];
            bytes memory err = abi.encodeWithSelector(AgentWallet.NotOwner.selector, c);
            vm.startPrank(c);
            vm.expectRevert(err);
            wallet.setAgent(c);
            vm.expectRevert(err);
            wallet.transferOwnership(c);
            vm.expectRevert(err);
            wallet.setDailyBudget(1_000_000e6);
            vm.expectRevert(err);
            wallet.setMerchant(c, true, 1_000_000e6);
            vm.expectRevert(err);
            wallet.pause();
            vm.expectRevert(err);
            wallet.unpause();
            vm.expectRevert(err);
            wallet.withdraw(c, 1);
            vm.stopPrank();
        }
    }

    function test_AgentFunctions_RejectOwnerAndStrangers() public {
        address[2] memory callers = [owner, stranger];
        for (uint256 i = 0; i < callers.length; i++) {
            address c = callers[i];
            bytes memory err = abi.encodeWithSelector(AgentWallet.NotAgent.selector, c);
            vm.startPrank(c);
            vm.expectRevert(err);
            wallet.openChannel(merchant, 1e6, DURATION);
            vm.expectRevert(err);
            wallet.pay(merchant, 1e6);
            vm.stopPrank();
        }
    }

    function test_TransferOwnership() public {
        vm.prank(owner);
        wallet.transferOwnership(stranger);
        assertEq(wallet.owner(), stranger);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(AgentWallet.NotOwner.selector, owner));
        wallet.pause();
    }

    // ---------------- openChannel ----------------

    function test_OpenChannel_LocksDepositAndCountsAgainstBudget() public {
        vm.expectEmit(true, true, false, true);
        emit AgentWallet.ChannelOpened(1, merchant, 1e6);
        vm.prank(agent);
        uint256 id = wallet.openChannel(merchant, 1e6, DURATION);

        PaymentChannel.Channel memory ch = channel.getChannel(id);
        assertEq(ch.payer, address(wallet));
        assertEq(ch.signer, agent);
        assertEq(ch.merchant, merchant);
        assertEq(ch.deposit, 1e6);

        assertEq(wallet.balance(), 99e6);
        assertEq(token.balanceOf(address(channel)), 1e6);
        assertEq(token.allowance(address(wallet), address(channel)), 0);
        assertEq(wallet.spentToday(), 1e6);
        assertEq(wallet.remainingToday(), DAILY_BUDGET - 1e6);
        assertEq(wallet.merchantSpentToday(merchant), 1e6);
        assertEq(wallet.merchantRemainingToday(merchant), MERCHANT_CAP - 1e6);
    }

    function test_OpenChannel_MerchantNotOnAllowlistReverts() public {
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentWallet.MerchantNotAllowed.selector, stranger));
        wallet.openChannel(stranger, 1e6, DURATION);
    }

    function test_OpenChannel_RemovedMerchantReverts() public {
        vm.prank(owner);
        wallet.setMerchant(merchant, false, MERCHANT_CAP);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentWallet.MerchantNotAllowed.selector, merchant));
        wallet.openChannel(merchant, 1e6, DURATION);
    }

    function test_OpenChannel_OverMerchantCapReverts() public {
        vm.startPrank(agent);
        wallet.openChannel(merchant, 2e6, DURATION);
        vm.expectRevert(abi.encodeWithSelector(AgentWallet.MerchantCapExceeded.selector, merchant, 1.5e6, 1e6));
        wallet.openChannel(merchant, 1.5e6, DURATION);
        wallet.openChannel(merchant, 1e6, DURATION); // exactly the remaining cap is fine
        vm.stopPrank();
        assertEq(wallet.merchantRemainingToday(merchant), 0);
    }

    function test_OpenChannel_OverDailyBudgetReverts() public {
        vm.startPrank(agent);
        wallet.openChannel(merchant, 3e6, DURATION);
        wallet.openChannel(merchant2, 1.5e6, DURATION);
        // 4.5 of 5 spent. merchant2 still has cap left (1.5), but the wallet budget does not.
        vm.expectRevert(abi.encodeWithSelector(AgentWallet.DailyBudgetExceeded.selector, 1e6, 0.5e6));
        wallet.openChannel(merchant2, 1e6, DURATION);
        wallet.openChannel(merchant2, 0.5e6, DURATION); // exactly the remaining budget is fine
        vm.stopPrank();
        assertEq(wallet.remainingToday(), 0);
    }

    function test_OpenChannel_SingleRequestLargerThanBudgetReverts() public {
        vm.prank(owner);
        wallet.setMerchant(merchant, true, 1_000e6);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentWallet.DailyBudgetExceeded.selector, 50e6, DAILY_BUDGET));
        wallet.openChannel(merchant, 50e6, DURATION);
    }

    function test_Budget_ResetsNextDay() public {
        vm.startPrank(agent);
        wallet.openChannel(merchant, 3e6, DURATION);
        wallet.openChannel(merchant2, 2e6, DURATION);
        vm.expectRevert(abi.encodeWithSelector(AgentWallet.DailyBudgetExceeded.selector, 1e6, 0));
        wallet.openChannel(merchant2, 1e6, DURATION);

        uint256 dayBefore = wallet.today();
        vm.warp((dayBefore + 1) * 1 days); // first second of the next UTC day
        assertEq(wallet.today(), dayBefore + 1);
        assertEq(wallet.spentToday(), 0);
        assertEq(wallet.remainingToday(), DAILY_BUDGET);
        wallet.openChannel(merchant, 3e6, DURATION);
        vm.stopPrank();

        assertEq(wallet.spentOnDay(dayBefore), 5e6); // history is kept
        assertEq(wallet.spentOnDay(dayBefore + 1), 3e6);
    }

    function test_LoweringBudgetBelowSpentBlocksFurtherSpending() public {
        vm.prank(agent);
        wallet.openChannel(merchant, 2e6, DURATION);
        vm.prank(owner);
        wallet.setDailyBudget(1e6);
        assertEq(wallet.remainingToday(), 0);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentWallet.DailyBudgetExceeded.selector, 1, 0));
        wallet.pay(merchant, 1);
    }

    // ---------------- pay ----------------

    function test_Pay_TransfersAndSharesBudgetWithChannels() public {
        vm.startPrank(agent);
        wallet.openChannel(merchant, 2e6, DURATION);
        vm.expectEmit(true, false, false, true);
        emit AgentWallet.Paid(merchant, 0.5e6);
        wallet.pay(merchant, 0.5e6);
        vm.stopPrank();

        assertEq(token.balanceOf(merchant), 0.5e6);
        assertEq(wallet.spentToday(), 2.5e6);
        assertEq(wallet.merchantSpentToday(merchant), 2.5e6);
    }

    function test_Pay_EnforcesSameRules() public {
        vm.startPrank(agent);
        vm.expectRevert(AgentWallet.ZeroAmount.selector);
        wallet.pay(merchant, 0);
        vm.expectRevert(abi.encodeWithSelector(AgentWallet.MerchantNotAllowed.selector, stranger));
        wallet.pay(stranger, 1e6);
        vm.expectRevert(abi.encodeWithSelector(AgentWallet.MerchantCapExceeded.selector, merchant, 4e6, 3e6));
        wallet.pay(merchant, 4e6);
        vm.stopPrank();
    }

    // ---------------- pause ----------------

    function test_Pause_BlocksAllAgentSpending() public {
        vm.expectEmit(true, false, false, false);
        emit AgentWallet.Paused(owner);
        vm.prank(owner);
        wallet.pause();
        assertTrue(wallet.paused());

        vm.startPrank(agent);
        vm.expectRevert(AgentWallet.WalletPaused.selector);
        wallet.openChannel(merchant, 1e6, DURATION);
        vm.expectRevert(AgentWallet.WalletPaused.selector);
        wallet.pay(merchant, 1e6);
        vm.stopPrank();
    }

    function test_Unpause_RestoresSpending() public {
        vm.startPrank(owner);
        wallet.pause();
        wallet.unpause();
        vm.stopPrank();
        vm.prank(agent);
        wallet.pay(merchant, 1e6);
        assertEq(token.balanceOf(merchant), 1e6);
    }

    function test_Pause_OwnerCanStillWithdrawEverything() public {
        vm.startPrank(owner);
        wallet.pause();
        wallet.withdraw(owner, 100e6);
        vm.stopPrank();
        assertEq(wallet.balance(), 0);
    }

    function test_Pause_DoesNotCancelDepositsAlreadyLocked() public {
        // Honest limit of the design: money already locked in a channel can still be
        // signed away by the agent key. Pause only stops NEW spending.
        vm.prank(agent);
        uint256 id = wallet.openChannel(merchant, 1e6, DURATION);
        vm.prank(owner);
        wallet.pause();

        channel.settle(id, 1e6, _voucher(AGENT_PK, id, 1e6));
        assertEq(token.balanceOf(merchant), 1e6);
    }

    // ---------------- agent key rotation ----------------

    function test_SetAgent_NewKeyTakesOverOldKeyIsLockedOut() public {
        uint256 newPk = 0xBEEF;
        address newAgent = vm.addr(newPk);

        vm.prank(agent);
        uint256 oldId = wallet.openChannel(merchant, 1e6, DURATION);

        vm.prank(owner);
        wallet.setAgent(newAgent);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(AgentWallet.NotAgent.selector, agent));
        wallet.pay(merchant, 1e6);

        vm.prank(newAgent);
        uint256 newId = wallet.openChannel(merchant, 1e6, DURATION);
        assertEq(channel.getChannel(newId).signer, newAgent);
        // The old channel keeps the signer it was opened with.
        assertEq(channel.getChannel(oldId).signer, agent);

        bytes memory wrongKeySig = _voucher(AGENT_PK, newId, 0.5e6);
        vm.expectRevert(PaymentChannel.InvalidVoucherSignature.selector);
        channel.settle(newId, 0.5e6, wrongKeySig);
        channel.settle(newId, 0.5e6, _voucher(newPk, newId, 0.5e6));
    }

    // ---------------- full flow ----------------

    function test_FullFlow_HundredCallsThenCloseRefundsWallet() public {
        vm.prank(agent);
        uint256 id = wallet.openChannel(merchant, 2e6, DURATION);

        // 100 API calls at 1 cent each, all off-chain.
        bytes memory sig;
        for (uint256 i = 1; i <= 100; i++) {
            sig = _voucher(AGENT_PK, id, i * 0.01e6);
        }

        vm.prank(merchant);
        channel.close(id, 1e6, sig);

        assertEq(token.balanceOf(merchant), 1e6);
        assertEq(wallet.balance(), 99e6); // unspent 1 RUSD came back to the wallet
        // The refund does not hand budget back: the limit is on what was put at risk today.
        assertEq(wallet.spentToday(), 2e6);
    }

    function test_FullFlow_ReclaimAfterTimeoutReturnsMoneyToWallet() public {
        vm.prank(agent);
        uint256 id = wallet.openChannel(merchant, 2e6, DURATION);
        vm.warp(block.timestamp + DURATION);
        channel.reclaim(id);
        assertEq(wallet.balance(), 100e6);
    }

    // ---------------- views ----------------

    function test_GetMerchants() public {
        vm.prank(agent);
        wallet.pay(merchant, 1e6);
        vm.prank(owner);
        wallet.setMerchant(merchant2, false, 7e6); // update in place, no duplicate entry

        AgentWallet.MerchantInfo[] memory list = wallet.getMerchants();
        assertEq(list.length, 2);
        assertEq(list[0].merchant, merchant);
        assertTrue(list[0].allowed);
        assertEq(list[0].dailyCap, MERCHANT_CAP);
        assertEq(list[0].spentToday, 1e6);
        assertEq(list[1].merchant, merchant2);
        assertFalse(list[1].allowed);
        assertEq(list[1].dailyCap, 7e6);
        assertEq(wallet.merchantRemainingToday(merchant2), 0);
    }

    // ---------------- fuzz ----------------

    /// @dev Whatever sequence of payments the agent tries, a day's spending never exceeds
    ///      the daily budget and no merchant ever receives more than its cap.
    function testFuzz_SpendingNeverExceedsRules(uint256[12] memory amounts, uint8 merchantBits) public {
        uint256 total;
        uint256[2] memory perMerchant;
        address[2] memory ms = [merchant, merchant2];

        vm.startPrank(agent);
        for (uint256 i = 0; i < amounts.length; i++) {
            uint256 amount = bound(amounts[i], 1, 4e6);
            uint256 idx = (merchantBits >> (i % 8)) & 1;
            bool fits = total + amount <= DAILY_BUDGET && perMerchant[idx] + amount <= MERCHANT_CAP;
            if (fits) {
                wallet.pay(ms[idx], amount);
                total += amount;
                perMerchant[idx] += amount;
            } else {
                vm.expectRevert();
                wallet.pay(ms[idx], amount);
            }
        }
        vm.stopPrank();

        assertEq(wallet.spentToday(), total);
        assertLe(wallet.spentToday(), DAILY_BUDGET);
        assertLe(token.balanceOf(merchant), MERCHANT_CAP);
        assertLe(token.balanceOf(merchant2), MERCHANT_CAP);
    }
}
