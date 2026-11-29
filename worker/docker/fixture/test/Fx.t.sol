// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {PortFx} from "../src/port/PortFx.sol";

interface IPing {
    function ping() external view returns (uint256);
}

contract FxTest is Test {
    function test_bothDeploy() public {
        address legacy = deployCode("LegacyFx.sol:LegacyFx");
        PortFx port = new PortFx();
        assertEq(IPing(legacy).ping(), port.ping());
    }
}
