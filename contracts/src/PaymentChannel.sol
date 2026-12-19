// SPDX-License-Identifier: MIT
pragma solidity ^0.8.31;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title PaymentChannel
/// @notice One-way payment channels for per-request API payments.
///
///         1. The payer opens a channel to a merchant and locks a deposit       (1 transaction).
///         2. For every API call the payer's `signer` key signs an off-chain
///            EIP-712 voucher: "channel N has now earned X in total".          (0 transactions)
///         3. The merchant settles the newest voucher whenever it wants.         (1 transaction)
///
///         Vouchers are cumulative, so the merchant only ever needs the latest one, and an
///         old voucher can never pay out twice: the contract pays `cumulativeAmount - settled`.
///         If the merchant disappears, the payer gets the unspent deposit back after `expiresAt`.
contract PaymentChannel is EIP712 {
    using SafeERC20 for IERC20;

    struct Channel {
        address payer; // who locked the deposit and receives refunds
        uint96 deposit; // total locked
        address merchant; // who gets paid
        uint96 settled; // total already paid out to the merchant
        address signer; // key whose vouchers are accepted (the agent key)
        uint40 openedAt;
        uint40 expiresAt; // after this the payer may reclaim what is left
        bool closed;
    }

    /// @dev EIP-712 type of the off-chain voucher.
    bytes32 public constant VOUCHER_TYPEHASH = keccak256("Voucher(uint256 channelId,uint256 cumulativeAmount)");

    uint256 public constant MIN_DURATION = 10 minutes;
    uint256 public constant MAX_DURATION = 30 days;

    IERC20 public immutable token;

    /// @notice Number of channels ever opened. Channel ids are 1..channelCount.
    uint256 public channelCount;

    mapping(uint256 => Channel) private _channels;

    event ChannelOpened(
        uint256 indexed channelId,
        address indexed payer,
        address indexed merchant,
        address signer,
        uint256 deposit,
        uint256 expiresAt
    );
    event Settled(uint256 indexed channelId, address indexed merchant, uint256 amount, uint256 cumulativeAmount);
    event ChannelClosed(uint256 indexed channelId, uint256 paidToMerchant, uint256 refundedToPayer);
    event ChannelReclaimed(uint256 indexed channelId, uint256 refundedToPayer);

    error ZeroAddress();
    error ZeroDeposit();
    error DepositTooLarge();
    error InvalidDuration(uint256 duration);
    error UnknownChannel(uint256 channelId);
    error ChannelIsClosed(uint256 channelId);
    error NotMerchant(address caller);
    error NothingToSettle(uint256 cumulativeAmount, uint256 alreadySettled);
    error ExceedsDeposit(uint256 cumulativeAmount, uint256 deposit);
    error InvalidVoucherSignature();
    error NotExpiredYet(uint256 expiresAt);

    constructor(IERC20 token_) EIP712("MiniRail PaymentChannel", "1") {
        if (address(token_) == address(0)) revert ZeroAddress();
        token = token_;
    }

    // ------------------------------------------------------------------
    // Payer side
    // ------------------------------------------------------------------

    /// @notice Open a channel and lock `deposit` tokens from the caller (needs an allowance).
    /// @param merchant  who can be paid from this channel
    /// @param signer    key whose signed vouchers the merchant may redeem
    /// @param deposit   maximum the merchant can ever receive from this channel
    /// @param duration  seconds until the payer may reclaim the unspent part
    function open(address merchant, address signer, uint256 deposit, uint256 duration)
        external
        returns (uint256 channelId)
    {
        if (merchant == address(0) || signer == address(0)) revert ZeroAddress();
        if (deposit == 0) revert ZeroDeposit();
        if (deposit > type(uint96).max) revert DepositTooLarge();
        if (duration < MIN_DURATION || duration > MAX_DURATION) revert InvalidDuration(duration);

        channelId = ++channelCount;
        uint256 expiresAt = block.timestamp + duration;
        _channels[channelId] = Channel({
            payer: msg.sender,
            deposit: uint96(deposit),
            merchant: merchant,
            settled: 0,
            signer: signer,
            openedAt: uint40(block.timestamp),
            expiresAt: uint40(expiresAt),
            closed: false
        });

        emit ChannelOpened(channelId, msg.sender, merchant, signer, deposit, expiresAt);
        token.safeTransferFrom(msg.sender, address(this), deposit);
    }

    /// @notice After the timeout, return the unspent deposit to the payer and close the channel.
    ///         Callable by anyone because the money can only go to the payer.
    function reclaim(uint256 channelId) external {
        Channel storage ch = _open(channelId);
        if (block.timestamp < ch.expiresAt) revert NotExpiredYet(ch.expiresAt);

        uint256 refund = ch.deposit - ch.settled;
        ch.closed = true;
        emit ChannelReclaimed(channelId, refund);
        if (refund > 0) token.safeTransfer(ch.payer, refund);
    }

    // ------------------------------------------------------------------
    // Merchant side
    // ------------------------------------------------------------------

    /// @notice Redeem a voucher. Pays the merchant the difference between the voucher's
    ///         cumulative amount and what was already settled. The channel stays open.
    ///         Callable by anyone because the money can only go to the merchant.
    function settle(uint256 channelId, uint256 cumulativeAmount, bytes calldata signature) external {
        Channel storage ch = _open(channelId);
        _settle(channelId, ch, cumulativeAmount, signature);
    }

    /// @notice Merchant closes the channel: optionally redeems a final voucher, then the
    ///         unspent deposit goes straight back to the payer without waiting for the timeout.
    ///         Pass `cumulativeAmount == settled` (and any signature) to close without a new voucher.
    function close(uint256 channelId, uint256 cumulativeAmount, bytes calldata signature) external {
        Channel storage ch = _open(channelId);
        if (msg.sender != ch.merchant) revert NotMerchant(msg.sender);

        uint256 paid;
        if (cumulativeAmount != ch.settled) {
            paid = _settle(channelId, ch, cumulativeAmount, signature);
        }

        uint256 refund = ch.deposit - ch.settled;
        ch.closed = true;
        emit ChannelClosed(channelId, paid, refund);
        if (refund > 0) token.safeTransfer(ch.payer, refund);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    function getChannel(uint256 channelId) external view returns (Channel memory) {
        return _channels[channelId];
    }

    /// @notice Channels `fromId..toId` inclusive, so a UI can list them without an indexer.
    function getChannels(uint256 fromId, uint256 toId) external view returns (Channel[] memory list) {
        if (toId > channelCount) toId = channelCount;
        if (fromId == 0) fromId = 1;
        if (fromId > toId) return new Channel[](0);
        list = new Channel[](toId - fromId + 1);
        for (uint256 i = fromId; i <= toId; i++) {
            list[i - fromId] = _channels[i];
        }
    }

    /// @notice The EIP-712 digest a signer must sign for a voucher. Handy for tests and clients.
    function voucherDigest(uint256 channelId, uint256 cumulativeAmount) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(VOUCHER_TYPEHASH, channelId, cumulativeAmount)));
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _open(uint256 channelId) private view returns (Channel storage ch) {
        ch = _channels[channelId];
        if (ch.payer == address(0)) revert UnknownChannel(channelId);
        if (ch.closed) revert ChannelIsClosed(channelId);
    }

    function _settle(uint256 channelId, Channel storage ch, uint256 cumulativeAmount, bytes calldata signature)
        private
        returns (uint256 amount)
    {
        uint256 already = ch.settled;
        // Replay protection: a voucher is only worth what it adds on top of `settled`.
        if (cumulativeAmount <= already) revert NothingToSettle(cumulativeAmount, already);
        if (cumulativeAmount > ch.deposit) revert ExceedsDeposit(cumulativeAmount, ch.deposit);
        // The digest binds chain id, this contract's address and the channel id, so a voucher
        // cannot be replayed on another chain, another deployment or another channel.
        if (!SignatureChecker.isValidSignatureNow(ch.signer, voucherDigest(channelId, cumulativeAmount), signature)) {
            revert InvalidVoucherSignature();
        }

        amount = cumulativeAmount - already;
        ch.settled = uint96(cumulativeAmount);
        emit Settled(channelId, ch.merchant, amount, cumulativeAmount);
        token.safeTransfer(ch.merchant, amount);
    }
}
