// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SlhDsaSha2128sVerifier} from "../src/SlhDsaSha2128sVerifier.sol";

/// Stands in for Arc's SLH-DSA precompile on a local fork. A fork runs a
/// plain EVM, which has nothing at the precompile's address, so the tests put
/// this code there: the same interface, checked by the Solidity verifier.
contract PrecompileStandIn is SlhDsaSha2128sVerifier {
    function verifySlhDsaSha2128s(bytes calldata vk, bytes calldata message, bytes calldata sig)
        external
        view
        returns (bool)
    {
        // Arc's precompile reverts on a key or signature of the wrong length.
        require(vk.length == 32 && sig.length == 7856, "wrong length");
        // forge-lint: disable-next-line(unsafe-typecast)
        return this.verify(bytes32(vk), message, sig);
    }
}
