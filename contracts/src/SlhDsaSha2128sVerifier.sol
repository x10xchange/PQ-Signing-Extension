// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// SLH-DSA-SHA2-128s (FIPS 205) signature verification, pure mode with an
/// empty context string: M' = 0x00 || 0x00 || message. The same check as
/// Arc's precompile. Parameters: n=16, h=63, d=7, h'=9, a=12, k=14, w=16.
/// About 0.95M gas.
///
/// NOT AUDITED, and not part of the account on Arc: the signer contract
/// calls Arc's precompile. This contract stands in for the precompile on a
/// local fork (test/PrecompileStandIn.sol), and is the starting point for a
/// chain that has no precompile.
///
/// Every F/H/T call hashes PK.seed || 48 zero bytes || ADRSc(22) || input
/// through the SHA-256 precompile and keeps the first 16 bytes. Values are
/// held left-aligned in a word.
contract SlhDsaSha2128sVerifier {
    /// `pk` is PK.seed || PK.root. Returns false for any invalid input.
    function verify(bytes32 pk, bytes calldata message, bytes calldata sig) external view returns (bool ok) {
        if (sig.length != 7856) return false;
        bytes16 r = bytes16(sig[0:16]);
        // H_msg = MGF1-SHA-256(R || PK.seed || SHA-256(R || PK.seed || PK.root || M'), 30)
        bytes32 inner = sha256(abi.encodePacked(r, pk, bytes2(0), message));
        uint256 digest = uint256(sha256(abi.encodePacked(r, bytes16(pk), inner, uint32(0))));
        assembly ("memory-safe") {
            function hashN(ptr, len) -> out {
                if iszero(staticcall(gas(), 2, ptr, len, 0, 32)) { revert(0, 0) }
                out := and(mload(0), 0xffffffffffffffffffffffffffffffff00000000000000000000000000000000)
            }
            let MASK := 0xffffffffffffffffffffffffffffffff00000000000000000000000000000000
            // buf: input of F and H. tbuf: input of T_k and T_len.
            let buf := mload(0x40)
            let tbuf := add(buf, 0x100)
            mstore(buf, and(pk, MASK))
            mstore(add(buf, 32), 0)
            mstore(tbuf, and(pk, MASK))
            mstore(add(tbuf, 32), 0)

            // ADRSc, left-aligned: layer<<248 | tree<<184 | type<<176 |
            // keypair<<144 | word2<<112 | word3<<80.
            let tree := and(shr(32, digest), 0x3fffffffffffff)
            let leaf := and(shr(16, digest), 0x1ff)
            let sp := add(sig.offset, 16)

            // FORS public key from the signature (type 3; roots under type 4).
            let fb := or(or(shl(184, tree), shl(176, 3)), shl(144, leaf))
            mstore(add(tbuf, 64), or(or(shl(184, tree), shl(176, 4)), shl(144, leaf)))
            for { let i := 0 } lt(i, 14) { i := add(i, 1) } {
                let idx := and(shr(sub(244, mul(12, i)), digest), 0xfff)
                let t := add(shl(12, i), idx)
                mstore(add(buf, 64), or(fb, shl(80, t)))
                mstore(add(buf, 86), and(calldataload(sp), MASK))
                let node := hashN(buf, 102)
                sp := add(sp, 16)
                for { let j := 0 } lt(j, 12) { j := add(j, 1) } {
                    t := shr(1, t)
                    mstore(add(buf, 64), or(fb, or(shl(112, add(j, 1)), shl(80, t))))
                    let auth := and(calldataload(sp), MASK)
                    switch and(shr(j, idx), 1)
                    case 0 {
                        mstore(add(buf, 86), node)
                        mstore(add(buf, 102), auth)
                    }
                    default {
                        mstore(add(buf, 86), auth)
                        mstore(add(buf, 102), node)
                    }
                    node := hashN(buf, 118)
                    sp := add(sp, 16)
                }
                mstore(add(tbuf, add(86, shl(4, i))), node)
            }
            let node := hashN(tbuf, 310)

            // Hypertree: 7 layers of WOTS+ public key, then a 9-level path.
            for { let layer := 0 } lt(layer, 7) { layer := add(layer, 1) } {
                let lb := or(shl(248, layer), shl(184, tree))
                // WOTS_PK address (type 1) goes in before the chain ends.
                mstore(add(tbuf, 64), or(lb, or(shl(176, 1), shl(144, leaf))))
                let hb := or(lb, shl(144, leaf)) // WOTS_HASH, type 0
                let csum := 0
                for { let i := 0 } lt(i, 35) { i := add(i, 1) } {
                    let d
                    switch lt(i, 32)
                    case 1 {
                        d := and(shr(sub(252, shl(2, i)), node), 0xf)
                        csum := add(csum, sub(15, d))
                    }
                    default { d := and(shr(shl(2, sub(34, i)), csum), 0xf) }
                    let x := and(calldataload(sp), MASK)
                    let cb := or(hb, shl(112, i))
                    for { let k := d } lt(k, 15) { k := add(k, 1) } {
                        mstore(add(buf, 64), or(cb, shl(80, k)))
                        mstore(add(buf, 86), x)
                        x := hashN(buf, 102)
                    }
                    mstore(add(tbuf, add(86, shl(4, i))), x)
                    sp := add(sp, 16)
                }
                node := hashN(tbuf, 646)

                let tb := or(lb, shl(176, 2)) // TREE, type 2
                let t := leaf
                for { let k := 0 } lt(k, 9) { k := add(k, 1) } {
                    t := shr(1, t)
                    mstore(add(buf, 64), or(tb, or(shl(112, add(k, 1)), shl(80, t))))
                    let auth := and(calldataload(sp), MASK)
                    switch and(shr(k, leaf), 1)
                    case 0 {
                        mstore(add(buf, 86), node)
                        mstore(add(buf, 102), auth)
                    }
                    default {
                        mstore(add(buf, 86), auth)
                        mstore(add(buf, 102), node)
                    }
                    node := hashN(buf, 118)
                    sp := add(sp, 16)
                }
                leaf := and(tree, 0x1ff)
                tree := shr(9, tree)
            }
            ok := eq(node, shl(128, pk)) // PK.root is the low 16 bytes
        }
    }
}
