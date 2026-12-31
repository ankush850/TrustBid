// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC721/ERC721.sol";

interface IAuctionHouseCreate {
    function createAuction(
        address nftAddress,
        uint256 tokenId,
        uint256 startingPrice,
        uint256 minDeposit,
        uint256 commitDuration,
        uint256 revealDuration,
        string calldata metadataCID
    ) external returns (uint256);
}

/**
 * @title NonERC721Mock
 * @notice Minimal deployed contract without ERC-721 functions for negative testing.
 */
contract NonERC721Mock {
    function ping() external pure returns (bool) {
        return true;
    }
}

/**
 * @title NoOpTransferNFTMock
 * @notice ERC-721 mock whose transferFrom returns without moving token ownership.
 */
contract NoOpTransferNFTMock is ERC721 {
    constructor() ERC721("NoOp Mock", "NOOP") {}

    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }

    function transferFrom(address, address, uint256) public pure override {}
}

/**
 * @title RevertingTransferNFTMock
 * @notice ERC-721 mock whose transferFrom always reverts to test atomic rollback.
 */
contract RevertingTransferNFTMock is ERC721 {
    bool public shouldRevert = true;

    constructor() ERC721("Reverting Mock", "REVT") {}

    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }

    function setShouldRevert(bool value) external {
        shouldRevert = value;
    }

    function transferFrom(address from, address to, uint256 tokenId) public override {
        if (shouldRevert) {
            revert("Mock transfer reverted");
        }
        super.transferFrom(from, to, tokenId);
    }
}

/**
 * @title ReentrantNFTMock
 * @notice ERC-721 mock that attempts to re-enter AuctionHouse.createAuction during transferFrom.
 */
contract ReentrantNFTMock is ERC721 {
    address public attackTarget;
    uint256 public reentryTokenId;
    bool public attackEnabled;
    bool private _attacking;

    constructor() ERC721("Reentrant Mock", "RENT") {}

    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }

    function configureAttack(address target, uint256 tokenId, bool enabled) external {
        attackTarget = target;
        reentryTokenId = tokenId;
        attackEnabled = enabled;
        if (enabled && target != address(0)) {
            _setApprovalForAll(address(this), target, true);
        }
    }

    function transferFrom(address from, address to, uint256 tokenId) public override {
        super.transferFrom(from, to, tokenId);
        if (attackEnabled && !_attacking) {
            _attacking = true;
            IAuctionHouseCreate(attackTarget).createAuction(
                address(this),
                reentryTokenId,
                1 ether,
                0.1 ether,
                3600,
                3600,
                "ipfs://QmReentrantAuctionCID"
            );
            _attacking = false;
        }
    }
}
