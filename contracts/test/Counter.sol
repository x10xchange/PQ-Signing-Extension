// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// A stand-in for "some other dapp's contract" in e2e/lifecycle.mjs.
contract Counter {
    uint256 public count;
    address public lastCaller;

    function increment() external payable {
        count++;
        lastCaller = msg.sender;
    }
}
