// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SlhDsaSha2128sVerifier} from "../src/SlhDsaSha2128sVerifier.sol";
import {SlhDsaSafeSigner, SlhDsaSafeSignerFactory} from "../src/SlhDsaSafeSigner.sol";
import {vm} from "./Vm.sol";

interface ISafeProxyFactory {
    function createProxyWithNonce(address singleton, bytes memory initializer, uint256 saltNonce)
        external
        returns (address proxy);
    function proxyCreationCode() external pure returns (bytes memory);
}

interface ISafe {
    function setup(
        address[] calldata owners,
        uint256 threshold,
        address to,
        bytes calldata data,
        address fallbackHandler,
        address paymentToken,
        uint256 payment,
        address payable paymentReceiver
    ) external;
    function execTransaction(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation,
        uint256 safeTxGas,
        uint256 baseGas,
        uint256 gasPrice,
        address gasToken,
        address payable refundReceiver,
        bytes memory signatures
    ) external payable returns (bool success);
    function addOwnerWithThreshold(address owner, uint256 threshold) external;
    function getThreshold() external view returns (uint256);
    function nonce() external view returns (uint256);
}

/// A real Safe (v1.4.1, as deployed on Arc mainnet) whose owner is an
/// SLH-DSA key. Runs on a fork of Arc; signatures come from the extension's
/// code through ffi (test/sign-safe-tx.ts).
contract SafeWithSlhDsaOwnerTest {
    // Safe v1.4.1. The same addresses on every chain.
    ISafeProxyFactory constant SAFE_FACTORY = ISafeProxyFactory(0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67);
    address constant SAFE_SINGLETON = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762; // SafeL2
    address constant FALLBACK_HANDLER = 0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99;
    // The public key of the test phrase (extension/test/core.test.ts).
    bytes32 constant PUBLIC_KEY = 0xe55cbc8a071351798641d375d9051bb287e410487feb54579be074e899605d9e;

    address payable constant RECIPIENT = payable(address(0xBEEF01));
    address constant WALLET = address(0xA11CE);

    event log_named_uint(string key, uint256 val);

    SlhDsaSafeSigner signer;
    ISafe safe;

    function setUp() public {
        vm.createSelectFork("arc");
        SlhDsaSafeSignerFactory signers = new SlhDsaSafeSignerFactory(new SlhDsaSha2128sVerifier());
        address expectedSigner = signers.addressOf(PUBLIC_KEY);
        signer = signers.deploy(PUBLIC_KEY);
        require(address(signer) == expectedSigner, "signer address is not the predicted one");
        require(address(signers.deploy(PUBLIC_KEY)) == expectedSigner, "second deploy must return the same signer");

        // The Safe starts with the SLH-DSA signer as its only owner, so its
        // address depends on nothing but the key.
        address[] memory owners = new address[](1);
        owners[0] = address(signer);
        bytes memory initializer = abi.encodeCall(
            ISafe.setup, (owners, 1, address(0), "", FALLBACK_HANDLER, address(0), 0, payable(address(0)))
        );
        bytes32 salt = keccak256(abi.encodePacked(keccak256(initializer), uint256(0)));
        bytes32 initCodeHash =
            keccak256(abi.encodePacked(SAFE_FACTORY.proxyCreationCode(), uint256(uint160(SAFE_SINGLETON))));
        address expectedSafe = address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(SAFE_FACTORY), salt, initCodeHash))))
        );
        safe = ISafe(SAFE_FACTORY.createProxyWithNonce(SAFE_SINGLETON, initializer, 0));
        require(address(safe) == expectedSafe, "Safe address is not the predicted one");
        vm.deal(address(safe), 10 ether);
    }

    function test_safe_executes_a_call_signed_by_the_slh_dsa_key() public {
        bytes memory signatures = pqOnly(slhSign(RECIPIENT, 1 ether, ""));
        uint256 g = gasleft();
        require(exec(RECIPIENT, 1 ether, "", signatures), "execution failed");
        emit log_named_uint("execTransaction gas", g - gasleft());
        require(RECIPIENT.balance == 1 ether, "recipient was not paid");

        // The same signature again: the Safe's nonce has moved on.
        vm.expectRevert();
        this.exec(RECIPIENT, 1 ether, "", signatures);
    }

    function test_safe_refuses_a_tampered_signature_and_a_changed_transaction() public {
        bytes memory slh = slhSign(RECIPIENT, 1 ether, "");
        vm.expectRevert();
        this.exec(RECIPIENT, 2 ether, "", pqOnly(slh)); // signed for 1, asked for 2
        slh[4000] ^= 0x01;
        vm.expectRevert();
        this.exec(RECIPIENT, 1 ether, "", pqOnly(slh));
        require(RECIPIENT.balance == 0, "recipient was paid");
    }

    /// The two locks: the key adds a regular wallet as second owner, and from
    /// then on the wallet must send the transaction and the key must sign it.
    function test_wallet_and_key_are_both_needed_after_pairing() public {
        bytes memory pair = abi.encodeCall(ISafe.addOwnerWithThreshold, (WALLET, 2));
        require(exec(address(safe), 0, pair, pqOnly(slhSign(address(safe), 0, pair))), "pairing failed");
        require(safe.getThreshold() == 2, "threshold is not 2");

        bytes memory slh = slhSign(RECIPIENT, 1 ether, "");

        vm.expectRevert(); // the key alone
        this.exec(RECIPIENT, 1 ether, "", pqOnly(slh));

        vm.expectRevert(); // both signatures present, but another address sends
        this.exec(RECIPIENT, 1 ether, "", walletAndPq(slh));

        vm.prank(WALLET);
        require(exec(RECIPIENT, 1 ether, "", walletAndPq(slh)), "two-lock execution failed");
        require(RECIPIENT.balance == 1 ether, "recipient was not paid");
    }

    // ---- helpers ----

    function exec(address to, uint256 value, bytes memory data, bytes memory signatures) public returns (bool) {
        return safe.execTransaction(to, value, data, 0, 0, 0, 0, address(0), payable(address(0)), signatures);
    }

    /// SLH-DSA signature of the Safe's next transaction, made by the extension's code.
    function slhSign(address to, uint256 value, bytes memory data) internal returns (bytes memory) {
        string[] memory command = new string[](8);
        command[0] = "node";
        command[1] = "test/sign-safe-tx.ts";
        command[2] = vm.toString(block.chainid);
        command[3] = vm.toString(address(safe));
        command[4] = vm.toString(to);
        command[5] = vm.toString(value);
        command[6] = vm.toString(data);
        command[7] = vm.toString(safe.nonce());
        return vm.ffi(command);
    }

    /// Safe's format for a contract owner's signature: owner, offset of the
    /// signature bytes, type 0; then length and bytes.
    function pqOnly(bytes memory slh) internal view returns (bytes memory) {
        return abi.encodePacked(uint256(uint160(address(signer))), uint256(65), uint8(0), slh.length, slh);
    }

    /// The wallet as sender (type 1, valid only when it sends the
    /// transaction) and the key's signature. Safe wants owners in ascending order.
    function walletAndPq(bytes memory slh) internal view returns (bytes memory) {
        bytes memory wallet = abi.encodePacked(uint256(uint160(WALLET)), uint256(0), uint8(1));
        bytes memory pq = abi.encodePacked(uint256(uint160(address(signer))), uint256(130), uint8(0));
        return WALLET < address(signer)
            ? abi.encodePacked(wallet, pq, slh.length, slh)
            : abi.encodePacked(pq, wallet, slh.length, slh);
    }
}
