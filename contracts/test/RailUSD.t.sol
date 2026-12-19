// SPDX-License-Identifier: MIT
pragma solidity ^0.8.31;

import {Test} from "forge-std/Test.sol";
import {RailUSD} from "../src/RailUSD.sol";

contract RailUSDTest is Test {
    RailUSD token;

    uint256 constant ALICE_PK = 0xA11CE;
    uint256 constant MALLORY_PK = 0xBAD;
    address alice;
    address mallory;
    address bob = makeAddr("bob");
    address relayer = makeAddr("relayer");

    bytes32 constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    function setUp() public {
        vm.warp(1_800_000_000);
        token = new RailUSD();
        alice = vm.addr(ALICE_PK);
        mallory = vm.addr(MALLORY_PK);
        token.mint(alice, 1_000e6);
    }

    // ---------------- helpers ----------------

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
    }

    /// @dev EIP-712 digest of an EIP-3009 authorization.
    function _authDigest(
        bytes32 typeHash,
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce
    ) internal view returns (bytes32) {
        return _digest(keccak256(abi.encode(typeHash, from, to, value, validAfter, validBefore, nonce)));
    }

    function _transferDigest(address from, address to, uint256 value, bytes32 nonce) internal view returns (bytes32) {
        return
            _authDigest(
                token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), from, to, value, 0, block.timestamp + 1 hours, nonce
            );
    }

    // ---------------- basics ----------------

    function test_Metadata() public view {
        assertEq(token.name(), "Rail USD");
        assertEq(token.symbol(), "RUSD");
        assertEq(token.decimals(), 6);
    }

    function test_DomainSeparatorMatchesEIP712() public view {
        bytes32 expected = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Rail USD"),
                keccak256("1"),
                block.chainid,
                address(token)
            )
        );
        assertEq(token.DOMAIN_SEPARATOR(), expected);
    }

    function test_FaucetMints() public {
        token.mint(bob, 5e6);
        assertEq(token.balanceOf(bob), 5e6);
    }

    function test_FaucetLimit() public {
        uint256 limit = token.FAUCET_LIMIT();
        vm.expectRevert(abi.encodeWithSelector(RailUSD.FaucetLimitExceeded.selector, limit + 1, limit));
        token.mint(bob, limit + 1);
    }

    // ---------------- EIP-2612 permit ----------------

    function _permitDigest(address owner, address spender, uint256 value, uint256 deadline)
        internal
        view
        returns (bytes32)
    {
        bytes32 structHash =
            keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, value, token.nonces(owner), deadline));
        return _digest(structHash);
    }

    function test_Permit_SetsAllowanceWithoutOwnerPayingGas() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_PK, _permitDigest(alice, bob, 100e6, deadline));

        vm.prank(relayer); // alice never sends a transaction
        token.permit(alice, bob, 100e6, deadline, v, r, s);

        assertEq(token.allowance(alice, bob), 100e6);
        assertEq(token.nonces(alice), 1);

        vm.prank(bob);
        token.transferFrom(alice, bob, 100e6);
        assertEq(token.balanceOf(bob), 100e6);
    }

    function test_Permit_ReplayReverts() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_PK, _permitDigest(alice, bob, 100e6, deadline));
        token.permit(alice, bob, 100e6, deadline, v, r, s);
        vm.expectRevert(); // nonce moved on, so the recovered signer no longer matches
        token.permit(alice, bob, 100e6, deadline, v, r, s);
    }

    function test_Permit_ExpiredReverts() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_PK, _permitDigest(alice, bob, 100e6, deadline));
        vm.warp(deadline + 1);
        vm.expectRevert();
        token.permit(alice, bob, 100e6, deadline, v, r, s);
    }

    function test_Permit_WrongSignerReverts() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(MALLORY_PK, _permitDigest(alice, mallory, 100e6, deadline));
        vm.expectRevert();
        token.permit(alice, mallory, 100e6, deadline, v, r, s);
    }

    // ---------------- EIP-3009 transferWithAuthorization ----------------

    function test_TransferWithAuthorization_RelayerSubmits() public {
        bytes32 nonce = keccak256("n1");
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_PK, _transferDigest(alice, bob, 10e6, nonce));

        assertFalse(token.authorizationState(alice, nonce));

        vm.expectEmit(true, true, false, false);
        emit RailUSD.AuthorizationUsed(alice, nonce);
        vm.prank(relayer);
        token.transferWithAuthorization(alice, bob, 10e6, 0, validBefore, nonce, v, r, s);

        assertEq(token.balanceOf(bob), 10e6);
        assertEq(token.balanceOf(alice), 990e6);
        assertTrue(token.authorizationState(alice, nonce));
    }

    function test_TransferWithAuthorization_ReplayReverts() public {
        bytes32 nonce = keccak256("n1");
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_PK, _transferDigest(alice, bob, 10e6, nonce));
        token.transferWithAuthorization(alice, bob, 10e6, 0, validBefore, nonce, v, r, s);

        vm.expectRevert(abi.encodeWithSelector(RailUSD.AuthorizationAlreadyUsed.selector, alice, nonce));
        token.transferWithAuthorization(alice, bob, 10e6, 0, validBefore, nonce, v, r, s);
    }

    function test_TransferWithAuthorization_NotYetValidReverts() public {
        bytes32 nonce = keccak256("n1");
        uint256 validAfter = block.timestamp + 10 minutes;
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            ALICE_PK,
            _authDigest(token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), alice, bob, 10e6, validAfter, validBefore, nonce)
        );

        vm.expectRevert(abi.encodeWithSelector(RailUSD.AuthorizationNotYetValid.selector, validAfter));
        token.transferWithAuthorization(alice, bob, 10e6, validAfter, validBefore, nonce, v, r, s);

        vm.warp(validAfter + 1);
        token.transferWithAuthorization(alice, bob, 10e6, validAfter, validBefore, nonce, v, r, s);
        assertEq(token.balanceOf(bob), 10e6);
    }

    function test_TransferWithAuthorization_ExpiredReverts() public {
        bytes32 nonce = keccak256("n1");
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_PK, _transferDigest(alice, bob, 10e6, nonce));
        vm.warp(validBefore);
        vm.expectRevert(abi.encodeWithSelector(RailUSD.AuthorizationExpired.selector, validBefore));
        token.transferWithAuthorization(alice, bob, 10e6, 0, validBefore, nonce, v, r, s);
    }

    function test_TransferWithAuthorization_WrongSignerReverts() public {
        bytes32 nonce = keccak256("n1");
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(MALLORY_PK, _transferDigest(alice, mallory, 10e6, nonce));
        vm.expectRevert(RailUSD.InvalidAuthorizationSignature.selector);
        token.transferWithAuthorization(alice, mallory, 10e6, 0, validBefore, nonce, v, r, s);
    }

    function test_TransferWithAuthorization_TamperedFieldsRevert() public {
        bytes32 nonce = keccak256("n1");
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_PK, _transferDigest(alice, bob, 10e6, nonce));

        vm.expectRevert(RailUSD.InvalidAuthorizationSignature.selector); // bigger amount
        token.transferWithAuthorization(alice, bob, 500e6, 0, validBefore, nonce, v, r, s);

        vm.expectRevert(RailUSD.InvalidAuthorizationSignature.selector); // other recipient
        token.transferWithAuthorization(alice, mallory, 10e6, 0, validBefore, nonce, v, r, s);

        vm.expectRevert(RailUSD.InvalidAuthorizationSignature.selector); // other nonce
        token.transferWithAuthorization(alice, bob, 10e6, 0, validBefore, keccak256("n2"), v, r, s);
    }

    function test_TransferWithAuthorization_NoncesAreIndependent() public {
        uint256 validBefore = block.timestamp + 1 hours;
        // Random nonces mean authorizations can be used in any order (unlike permit's counter).
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(ALICE_PK, _transferDigest(alice, bob, 2e6, keccak256("second")));
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(ALICE_PK, _transferDigest(alice, bob, 1e6, keccak256("first")));
        token.transferWithAuthorization(alice, bob, 2e6, 0, validBefore, keccak256("second"), v2, r2, s2);
        token.transferWithAuthorization(alice, bob, 1e6, 0, validBefore, keccak256("first"), v1, r1, s1);
        assertEq(token.balanceOf(bob), 3e6);
    }

    function testFuzz_TransferWithAuthorization(uint256 value, bytes32 nonce) public {
        value = bound(value, 0, 1_000e6);
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_PK, _transferDigest(alice, bob, value, nonce));
        vm.prank(relayer);
        token.transferWithAuthorization(alice, bob, value, 0, validBefore, nonce, v, r, s);
        assertEq(token.balanceOf(bob), value);
        assertEq(token.balanceOf(alice), 1_000e6 - value);
    }

    // ---------------- EIP-3009 receiveWithAuthorization ----------------

    function test_ReceiveWithAuthorization_OnlyPayeeCanSubmit() public {
        bytes32 nonce = keccak256("n1");
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            ALICE_PK, _authDigest(token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), alice, bob, 10e6, 0, validBefore, nonce)
        );

        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(RailUSD.CallerMustBePayee.selector, relayer, bob));
        token.receiveWithAuthorization(alice, bob, 10e6, 0, validBefore, nonce, v, r, s);

        vm.prank(bob);
        token.receiveWithAuthorization(alice, bob, 10e6, 0, validBefore, nonce, v, r, s);
        assertEq(token.balanceOf(bob), 10e6);
    }

    function test_ReceiveSignatureCannotBeUsedAsTransfer() public {
        bytes32 nonce = keccak256("n1");
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            ALICE_PK, _authDigest(token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), alice, bob, 10e6, 0, validBefore, nonce)
        );
        // Different type hash => different digest => signature does not verify.
        vm.expectRevert(RailUSD.InvalidAuthorizationSignature.selector);
        token.transferWithAuthorization(alice, bob, 10e6, 0, validBefore, nonce, v, r, s);
    }

    // ---------------- EIP-3009 cancelAuthorization ----------------

    function _cancelDigest(address authorizer, bytes32 nonce) internal view returns (bytes32) {
        return _digest(keccak256(abi.encode(token.CANCEL_AUTHORIZATION_TYPEHASH(), authorizer, nonce)));
    }

    function test_CancelAuthorization_BlocksLaterUse() public {
        bytes32 nonce = keccak256("n1");
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_PK, _transferDigest(alice, bob, 10e6, nonce));
        (uint8 cv, bytes32 cr, bytes32 cs) = vm.sign(ALICE_PK, _cancelDigest(alice, nonce));

        vm.expectEmit(true, true, false, false);
        emit RailUSD.AuthorizationCanceled(alice, nonce);
        token.cancelAuthorization(alice, nonce, cv, cr, cs);

        vm.expectRevert(abi.encodeWithSelector(RailUSD.AuthorizationAlreadyUsed.selector, alice, nonce));
        token.transferWithAuthorization(alice, bob, 10e6, 0, validBefore, nonce, v, r, s);
    }

    function test_CancelAuthorization_WrongSignerReverts() public {
        bytes32 nonce = keccak256("n1");
        (uint8 cv, bytes32 cr, bytes32 cs) = vm.sign(MALLORY_PK, _cancelDigest(alice, nonce));
        vm.expectRevert(RailUSD.InvalidAuthorizationSignature.selector);
        token.cancelAuthorization(alice, nonce, cv, cr, cs);
    }

    function test_CancelAuthorization_AlreadyUsedReverts() public {
        bytes32 nonce = keccak256("n1");
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_PK, _transferDigest(alice, bob, 10e6, nonce));
        token.transferWithAuthorization(alice, bob, 10e6, 0, validBefore, nonce, v, r, s);

        (uint8 cv, bytes32 cr, bytes32 cs) = vm.sign(ALICE_PK, _cancelDigest(alice, nonce));
        vm.expectRevert(abi.encodeWithSelector(RailUSD.AuthorizationAlreadyUsed.selector, alice, nonce));
        token.cancelAuthorization(alice, nonce, cv, cr, cs);
    }
}
