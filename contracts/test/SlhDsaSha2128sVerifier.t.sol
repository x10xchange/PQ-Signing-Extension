// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SlhDsaSha2128sVerifier} from "../src/SlhDsaSha2128sVerifier.sol";
import {vm} from "./Vm.sol";

/// Checks the verifier against the shared vectors in ../vectors: items of
/// pk(32) || message(32) || sig(7856).
contract SlhDsaSha2128sVerifierTest {
    uint256 constant ITEM = 64 + 7856;

    event log_named_uint(string key, uint256 val);

    SlhDsaSha2128sVerifier verifier = new SlhDsaSha2128sVerifier();

    function cut(bytes calldata b, uint256 from, uint256 len) external pure returns (bytes memory) {
        return b[from:from + len];
    }

    /// Made by the extension's code (noble post-quantum), with its context string.
    function test_accepts_extension_signatures_and_refuses_tampering() public {
        check("../vectors/eip712-context.bin", "extended-exchange/eip712/v1", 4);
    }

    /// Made by RustCrypto slh-dsa 0.1.0, with an empty context.
    function test_accepts_rustcrypto_signatures_and_refuses_tampering() public {
        check("../vectors/rustcrypto-empty-context.bin", "", 8);
    }

    function check(string memory path, bytes memory ctx, uint256 count) internal {
        bytes memory all = vm.readFileBinary(path);
        require(all.length == count * ITEM, "unexpected vector file size");
        uint256 total;
        for (uint256 i; i < count; ++i) {
            bytes32 pk = bytes32(this.cut(all, i * ITEM, 32));
            bytes memory message = this.cut(all, i * ITEM + 32, 32);
            bytes memory sig = this.cut(all, i * ITEM + 64, 7856);

            uint256 g = gasleft();
            bool ok = verifier.verify(pk, ctx, message, sig);
            total += g - gasleft();
            require(ok, "valid signature refused");

            // One flipped bit anywhere must fail: R, FORS, WOTS chain, auth path.
            uint256[4] memory spots = [uint256(3), 1000, 3000, 7855];
            for (uint256 s; s < spots.length; ++s) {
                sig[spots[s]] ^= 0x01;
                require(!verifier.verify(pk, ctx, message, sig), "tampered signature accepted");
                sig[spots[s]] ^= 0x01;
            }
            message[0] ^= 0x80;
            require(!verifier.verify(pk, ctx, message, sig), "wrong message accepted");
            message[0] ^= 0x80;
            require(!verifier.verify(pk ^ bytes32(uint256(1)), ctx, message, sig), "wrong root accepted");
            require(!verifier.verify(pk ^ bytes32(uint256(1) << 255), ctx, message, sig), "wrong seed accepted");
            require(!verifier.verify(pk, bytes.concat(ctx, "x"), message, sig), "wrong context accepted");
        }
        emit log_named_uint("mean verify gas", total / count);
    }
}
