// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Arc's precompile for SLH-DSA-SHA2-128s (FIPS 205, pure signing, empty
/// context string). From Arc's node source, contracts/src/pq/IPQ.sol.
interface IPQ {
    function verifySlhDsaSha2128s(bytes memory vk, bytes memory message, bytes memory sig)
        external
        view
        returns (bool);
}

/// An SLH-DSA public key in the form of a Safe owner. Arc only.
///
/// A Safe (v1.5.0 or later) asks an owner that is a contract to confirm a
/// transaction hash (ERC-1271). This contract confirms it when the signature
/// is a valid SLH-DSA-SHA2-128s signature, under its one fixed key, of the
/// label the Extended PQ Signer extension uses followed by that hash. Arc's
/// precompile does the check.
///
/// It holds no funds and has no other function. NOT AUDITED.
contract SlhDsaSafeSigner {
    bytes4 internal constant MAGIC = 0x1626ba7e; // isValidSignature(bytes32,bytes)
    address internal constant PRECOMPILE = 0x1800000000000000000000000000000000000004;
    bytes internal constant LABEL = "extended-exchange/eip712/v2";

    bytes32 public immutable publicKey;

    constructor(bytes32 publicKey_) {
        publicKey = publicKey_;
    }

    /// ERC-1271. Valid only when the precompile answers exactly `true`. It
    /// reverts on input it cannot parse, and on a chain without it the call
    /// returns nothing: both count as invalid.
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        (bool ok, bytes memory answer) = PRECOMPILE.staticcall(
            abi.encodeCall(
                IPQ.verifySlhDsaSha2128s, (abi.encodePacked(publicKey), abi.encodePacked(LABEL, hash), signature)
            )
        );
        // The cast keeps all 32 bytes: the length is checked first.
        // forge-lint: disable-next-line(unsafe-typecast)
        bool valid = ok && answer.length == 32 && bytes32(answer) == bytes32(uint256(1));
        return valid ? MAGIC : bytes4(0xffffffff);
    }
}

/// Deploys signers at addresses that depend only on this factory and the
/// public key, so a user who restores a key can compute the address again.
contract SlhDsaSafeSignerFactory {
    function addressOf(bytes32 publicKey) public view returns (address) {
        bytes32 initCodeHash = keccak256(abi.encodePacked(type(SlhDsaSafeSigner).creationCode, abi.encode(publicKey)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(0), initCodeHash)))));
    }

    /// Anyone may deploy the signer of any key: a signer only verifies.
    function deploy(bytes32 publicKey) external returns (SlhDsaSafeSigner signer) {
        signer = SlhDsaSafeSigner(addressOf(publicKey));
        if (address(signer).code.length == 0) signer = new SlhDsaSafeSigner{salt: 0}(publicKey);
    }
}
