// SPDX-License-Identifier: MIT
pragma solidity ^0.8.31;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {PaymentChannel} from "./PaymentChannel.sol";

/// @title AgentWallet
/// @notice Holds a human owner's money and lets an AI agent spend it only inside on-chain rules.
///
///         The owner keeps full control (fund, withdraw, change rules, pause).
///         The agent key can do exactly two things, both checked against the rules:
///           - `openChannel`: lock a deposit in a PaymentChannel towards an allowed merchant
///           - `pay`:         pay an allowed merchant directly
///
///         Rules: global pause switch, merchant allowlist, a daily budget for the whole wallet,
///         and a daily cap per merchant. A deposit counts against the budget when the channel
///         is opened, because from that moment the agent can sign it away off-chain.
///         So if the agent key leaks, the loss is bounded by today's remaining budget plus
///         whatever is still unspent in channels that are already open.
contract AgentWallet {
    using SafeERC20 for IERC20;

    struct MerchantRule {
        bool allowed;
        uint256 dailyCap; // max this merchant can receive per day
    }

    IERC20 public immutable token;
    PaymentChannel public immutable channel;

    address public owner;
    address public agent;
    bool public paused;
    uint256 public dailyBudget;

    mapping(address => MerchantRule) public merchantRules;
    address[] private _merchantList;
    mapping(address => bool) private _merchantSeen;

    /// @dev day index (block.timestamp / 1 days, UTC) => amount spent that day
    mapping(uint256 => uint256) public spentOnDay;
    mapping(uint256 => mapping(address => uint256)) public merchantSpentOnDay;

    event Funded(address indexed from, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);
    event AgentChanged(address indexed previousAgent, address indexed newAgent);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event DailyBudgetChanged(uint256 newDailyBudget);
    event MerchantRuleChanged(address indexed merchant, bool allowed, uint256 dailyCap);
    event Paused(address indexed by);
    event Unpaused(address indexed by);
    event Paid(address indexed merchant, uint256 amount);
    event ChannelOpened(uint256 indexed channelId, address indexed merchant, uint256 deposit);

    error NotOwner(address caller);
    error NotAgent(address caller);
    error ZeroAddress();
    error ZeroAmount();
    error WalletPaused();
    error MerchantNotAllowed(address merchant);
    error DailyBudgetExceeded(uint256 requested, uint256 remaining);
    error MerchantCapExceeded(address merchant, uint256 requested, uint256 remaining);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner(msg.sender);
        _;
    }

    modifier onlyAgent() {
        if (msg.sender != agent) revert NotAgent(msg.sender);
        _;
    }

    constructor(address owner_, address agent_, IERC20 token_, PaymentChannel channel_, uint256 dailyBudget_) {
        if (owner_ == address(0) || address(token_) == address(0) || address(channel_) == address(0)) {
            revert ZeroAddress();
        }
        owner = owner_;
        agent = agent_;
        token = token_;
        channel = channel_;
        dailyBudget = dailyBudget_;
        emit OwnershipTransferred(address(0), owner_);
        emit AgentChanged(address(0), agent_);
        emit DailyBudgetChanged(dailyBudget_);
    }

    // ------------------------------------------------------------------
    // Funding
    // ------------------------------------------------------------------

    /// @notice Fund the wallet in ONE transaction using an EIP-2612 permit signature,
    ///         instead of the usual approve + transferFrom pair.
    function fundWithPermit(uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external {
        if (amount == 0) revert ZeroAmount();
        // If someone front-runs the permit, the allowance is already set and the
        // transferFrom below still succeeds, so a failing permit call is ignored.
        try IERC20Permit(address(token)).permit(msg.sender, address(this), amount, deadline, v, r, s) {} catch {}
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Funded(msg.sender, amount);
    }

    /// @notice Fund with a normal allowance. Plain token transfers to this address also work.
    function fund(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Funded(msg.sender, amount);
    }

    function withdraw(address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        token.safeTransfer(to, amount);
        emit Withdrawn(to, amount);
    }

    // ------------------------------------------------------------------
    // Owner: rules
    // ------------------------------------------------------------------

    function setAgent(address newAgent) external onlyOwner {
        emit AgentChanged(agent, newAgent);
        agent = newAgent;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function setDailyBudget(uint256 newDailyBudget) external onlyOwner {
        dailyBudget = newDailyBudget;
        emit DailyBudgetChanged(newDailyBudget);
    }

    /// @notice Add, update or remove a merchant. `allowed = false` blocks it.
    function setMerchant(address merchant, bool allowed, uint256 dailyCap) external onlyOwner {
        if (merchant == address(0)) revert ZeroAddress();
        merchantRules[merchant] = MerchantRule(allowed, dailyCap);
        if (!_merchantSeen[merchant]) {
            _merchantSeen[merchant] = true;
            _merchantList.push(merchant);
        }
        emit MerchantRuleChanged(merchant, allowed, dailyCap);
    }

    function pause() external onlyOwner {
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    // ------------------------------------------------------------------
    // Agent: spending
    // ------------------------------------------------------------------

    /// @notice Lock `deposit` in a payment channel to `merchant`. Vouchers for that channel
    ///         are signed by the current agent key.
    function openChannel(address merchant, uint256 deposit, uint256 duration)
        external
        onlyAgent
        returns (uint256 channelId)
    {
        _spend(merchant, deposit);
        token.forceApprove(address(channel), deposit);
        channelId = channel.open(merchant, agent, deposit, duration);
        emit ChannelOpened(channelId, merchant, deposit);
    }

    /// @notice Pay a merchant directly on-chain (one transaction per payment).
    function pay(address merchant, uint256 amount) external onlyAgent {
        _spend(merchant, amount);
        token.safeTransfer(merchant, amount);
        emit Paid(merchant, amount);
    }

    /// @dev All rule checks live here so both spending paths enforce exactly the same policy.
    function _spend(address merchant, uint256 amount) private {
        if (paused) revert WalletPaused();
        if (amount == 0) revert ZeroAmount();

        MerchantRule memory rule = merchantRules[merchant];
        if (!rule.allowed) revert MerchantNotAllowed(merchant);

        uint256 day = today();
        uint256 spent = spentOnDay[day];
        uint256 remaining = dailyBudget > spent ? dailyBudget - spent : 0;
        if (amount > remaining) revert DailyBudgetExceeded(amount, remaining);

        uint256 merchantSpent = merchantSpentOnDay[day][merchant];
        uint256 merchantRemaining = rule.dailyCap > merchantSpent ? rule.dailyCap - merchantSpent : 0;
        if (amount > merchantRemaining) revert MerchantCapExceeded(merchant, amount, merchantRemaining);

        spentOnDay[day] = spent + amount;
        merchantSpentOnDay[day][merchant] = merchantSpent + amount;
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice Current day index (UTC). Budgets reset when this changes.
    function today() public view returns (uint256) {
        return block.timestamp / 1 days;
    }

    function balance() external view returns (uint256) {
        return token.balanceOf(address(this));
    }

    function spentToday() public view returns (uint256) {
        return spentOnDay[today()];
    }

    function remainingToday() external view returns (uint256) {
        uint256 spent = spentToday();
        return dailyBudget > spent ? dailyBudget - spent : 0;
    }

    function merchantSpentToday(address merchant) public view returns (uint256) {
        return merchantSpentOnDay[today()][merchant];
    }

    function merchantRemainingToday(address merchant) external view returns (uint256) {
        MerchantRule memory rule = merchantRules[merchant];
        if (!rule.allowed) return 0;
        uint256 spent = merchantSpentToday(merchant);
        return rule.dailyCap > spent ? rule.dailyCap - spent : 0;
    }

    struct MerchantInfo {
        address merchant;
        bool allowed;
        uint256 dailyCap;
        uint256 spentToday;
    }

    /// @notice Every merchant ever configured, with today's spending, for the owner console.
    function getMerchants() external view returns (MerchantInfo[] memory list) {
        uint256 n = _merchantList.length;
        uint256 day = today();
        list = new MerchantInfo[](n);
        for (uint256 i = 0; i < n; i++) {
            address m = _merchantList[i];
            MerchantRule memory rule = merchantRules[m];
            list[i] = MerchantInfo(m, rule.allowed, rule.dailyCap, merchantSpentOnDay[day][m]);
        }
    }
}
