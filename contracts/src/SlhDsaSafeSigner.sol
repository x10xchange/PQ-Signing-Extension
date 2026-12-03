// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {SlhDsaSha2128sVerifier} from "./SlhDsaSha2128sVerifier.sol";

/// An SLH-DSA public key in the form of a Safe owner.
///
/// A Safe asks an owner that is a contract to confirm a transaction hash
/// (ERC-1271). This contract confirms it when the signature is a valid
/// SLH-DSA-SHA2-128s signature of that hash under its one fixed key, with
/// the context string the Extended PQ Signer extension uses.
///
/// It holds no funds and has no other function. NOT AUDITED.
contract SlhDsaSafeSigner {
    bytes4 internal constant MAGIC = 0x1626ba7e; // isValidSignature(bytes32,bytes)
    bytes4 internal constant LEGACY_MAGIC = 0x20c13b0b; // isValidSignature(bytes,bytes)
    bytes internal constant CONTEXT = "extended-exchange/eip712/v1";

    SlhDsaSha2128sVerifier public immutable verifier;
    bytes32 public immutable publicKey;

    constructor(SlhDsaSha2128sVerifier verifier_, bytes32 publicKey_) {
        verifier = verifier_;
        publicKey = publicKey_;
    }

    /// ERC-1271. Safe 1.5 and later, and dapps, call this form.
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        return verifier.verify(publicKey, CONTEXT, abi.encodePacked(hash), signature) ? MAGIC : bytes4(0xffffffff);
    }

    /// The older form, which Safe up to 1.4.1 calls: `data` is what the Safe
    /// hashes to get its transaction hash.
    function isValidSignature(bytes calldata data, bytes calldata signature) external view returns (bytes4) {
        return verifier.verify(publicKey, CONTEXT, abi.encodePacked(keccak256(data)), signature)
            ? LEGACY_MAGIC
            : bytes4(0xffffffff);
    }
}

/// Deploys signers at addresses that depend only on this factory and the
/// public key, so a user who restores a key can compute the address again.
contract SlhDsaSafeSignerFactory {
    SlhDsaSha2128sVerifier public immutable verifier;

    constructor(SlhDsaSha2128sVerifier verifier_) {
        verifier = verifier_;
    }

    function addressOf(bytes32 publicKey) public view returns (address) {
        bytes32 initCodeHash =
            keccak256(abi.encodePacked(type(SlhDsaSafeSigner).creationCode, abi.encode(verifier, publicKey)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(0), initCodeHash)))));
    }

    /// Anyone may deploy the signer of any key: a signer only verifies.
    function deploy(bytes32 publicKey) external returns (SlhDsaSafeSigner signer) {
        signer = SlhDsaSafeSigner(addressOf(publicKey));
        if (address(signer).code.length == 0) signer = new SlhDsaSafeSigner{salt: 0}(verifier, publicKey);
    }
}
