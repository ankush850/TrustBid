// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../AuctionHouse.sol";

/// @dev Test-only harness. Never deploy as the production AuctionHouse.
contract AuctionPhaseHarness is AuctionHouse {
    function markSettledForTest(uint256 auctionId) external {
        require(auctions[auctionId].seller != address(0), "Auction does not exist");
        auctions[auctionId].status = AuctionStatus.SETTLED;
    }
}
