// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// The few forge cheatcodes these tests use (in place of forge-std).
interface Vm {
    function readFileBinary(string calldata path) external view returns (bytes memory);
    function createSelectFork(string calldata urlOrAlias) external returns (uint256);
    function ffi(string[] calldata command) external returns (bytes memory);
    function deal(address account, uint256 balance) external;
    function etch(address target, bytes calldata code) external;
    function prank(address sender) external;
    function expectRevert() external;
    function toString(address value) external pure returns (string memory);
    function toString(uint256 value) external pure returns (string memory);
    function toString(bytes calldata value) external pure returns (string memory);
}

Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);
