const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

describe("AuctionHouse Security & Lifecycle", function () {
  const STARTING_PRICE = ethers.parseEther("1");
  const MIN_DEPOSIT = ethers.parseEther("0.1");
  const COMMIT_DURATION = 3600n;
  const REVEAL_DURATION = 1800n;
  const METADATA_CID = "ipfs://QmAuctionAssetMetadataCID001";

  const AuctionStatus = {
    ACTIVE: 0n,
    SETTLED: 1n,
    CANCELLED: 2n,
    DISPUTED: 3n,
  };

  const Phase = {
    COMMIT: 0n,
    REVEAL: 1n,
    ENDED: 2n,
    SETTLED: 3n,
  };

  async function deployFixture() {
    const [deployer, seller, otherSeller, buyer, thirdParty] = await ethers.getSigners();

    const AssetNFT = await ethers.getContractFactory("AssetNFT");
    const nft = await AssetNFT.deploy();
    await nft.waitForDeployment();

    const AuctionHouse = await ethers.getContractFactory("AuctionHouse");
    const auctionHouse = await AuctionHouse.deploy();
    await auctionHouse.waitForDeployment();

    return {
      deployer,
      seller,
      otherSeller,
      buyer,
      thirdParty,
      nft,
      auctionHouse,
      nftAddress: await nft.getAddress(),
      auctionHouseAddress: await auctionHouse.getAddress(),
    };
  }

  async function mintAndApprove(nft, owner, auctionHouseAddress, tokenId, uri = METADATA_CID) {
    await nft.connect(owner).mintAsset(owner.address, uri);
    await nft.connect(owner).approve(auctionHouseAddress, tokenId);
  }

  describe("Deployment", function () {
    it("Initializes nextAuctionId and getAuctionCount to 0", async function () {
      const { auctionHouse } = await deployFixture();
      expect(await auctionHouse.nextAuctionId()).to.equal(0);
      expect(await auctionHouse.getAuctionCount()).to.equal(0);
    });
  });

  describe("Successful Auction Creation & NFT Escrow", function () {
    it("Creates an auction using single-token approval, escrows NFT, initializes state, and emits events", async function () {
      const { seller, nft, auctionHouse, nftAddress, auctionHouseAddress } = await deployFixture();
      await mintAndApprove(nft, seller, auctionHouseAddress, 1);

      const expectedId = await auctionHouse
        .connect(seller)
        .createAuction.staticCall(
          nftAddress,
          1,
          STARTING_PRICE,
          MIN_DEPOSIT,
          COMMIT_DURATION,
          REVEAL_DURATION,
          METADATA_CID
        );
      expect(expectedId).to.equal(0n);

      const tx = await auctionHouse
        .connect(seller)
        .createAuction(
          nftAddress,
          1,
          STARTING_PRICE,
          MIN_DEPOSIT,
          COMMIT_DURATION,
          REVEAL_DURATION,
          METADATA_CID
        );
      const receipt = await tx.wait();
      const block = await ethers.provider.getBlock(receipt.blockNumber);
      const expectedCommitDeadline = BigInt(block.timestamp) + COMMIT_DURATION;
      const expectedRevealDeadline = expectedCommitDeadline + REVEAL_DURATION;

      await expect(tx)
        .to.emit(nft, "Transfer")
        .withArgs(seller.address, auctionHouseAddress, 1n)
        .and.to.emit(auctionHouse, "AuctionCreated")
        .withArgs(
          0n,
          seller.address,
          nftAddress,
          1n,
          STARTING_PRICE,
          expectedCommitDeadline,
          expectedRevealDeadline,
          METADATA_CID
        );

      expect(await nft.ownerOf(1)).to.equal(auctionHouseAddress);
      expect(await nft.balanceOf(seller.address)).to.equal(0n);
      expect(await nft.balanceOf(auctionHouseAddress)).to.equal(1n);
      expect(await nft.tokenURI(1)).to.equal(METADATA_CID);

      expect(await auctionHouse.nextAuctionId()).to.equal(1n);
      expect(await auctionHouse.getAuctionCount()).to.equal(1n);

      const auction = await auctionHouse.auctions(0);
      expect(auction.auctionId).to.equal(0n);
      expect(auction.seller).to.equal(seller.address);
      expect(auction.nftAddress).to.equal(nftAddress);
      expect(auction.tokenId).to.equal(1n);
      expect(auction.metadataCID).to.equal(METADATA_CID);
      expect(auction.startingPrice).to.equal(STARTING_PRICE);
      expect(auction.minDeposit).to.equal(MIN_DEPOSIT);
      expect(auction.commitDeadline).to.equal(expectedCommitDeadline);
      expect(auction.revealDeadline).to.equal(expectedRevealDeadline);
      expect(auction.highestBidder).to.equal(ethers.ZeroAddress);
      expect(auction.highestBid).to.equal(0n);
      expect(auction.status).to.equal(AuctionStatus.ACTIVE);

      expect(await auctionHouse.getPhase(0)).to.equal(Phase.COMMIT);
    });

    it("Creates an auction using setApprovalForAll operator approval", async function () {
      const { seller, nft, auctionHouse, nftAddress, auctionHouseAddress } = await deployFixture();
      await nft.connect(seller).mintAsset(seller.address, METADATA_CID);
      await nft.connect(seller).setApprovalForAll(auctionHouseAddress, true);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            nftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      )
        .to.emit(auctionHouse, "AuctionCreated");

      expect(await nft.ownerOf(1)).to.equal(auctionHouseAddress);
      expect(await auctionHouse.getAuctionCount()).to.equal(1n);
    });

    it("Allows permissionless creation by any seller and calculates exact deadlines across phases", async function () {
      const { otherSeller, nft, auctionHouse, nftAddress, auctionHouseAddress } =
        await deployFixture();
      await mintAndApprove(nft, otherSeller, auctionHouseAddress, 1);

      const tx = await auctionHouse
        .connect(otherSeller)
        .createAuction(
          nftAddress,
          1,
          STARTING_PRICE,
          MIN_DEPOSIT,
          COMMIT_DURATION,
          REVEAL_DURATION,
          METADATA_CID
        );
      const receipt = await tx.wait();
      const block = await ethers.provider.getBlock(receipt.blockNumber);
      const commitDeadline = BigInt(block.timestamp) + COMMIT_DURATION;
      const revealDeadline = commitDeadline + REVEAL_DURATION;

      const auction = await auctionHouse.auctions(0);
      expect(auction.seller).to.equal(otherSeller.address);
      expect(auction.commitDeadline).to.equal(commitDeadline);
      expect(auction.revealDeadline).to.equal(revealDeadline);

      expect(await auctionHouse.getPhase(0)).to.equal(Phase.COMMIT);
      await time.increaseTo(commitDeadline);
      expect(await auctionHouse.getPhase(0)).to.equal(Phase.REVEAL);
      await time.increaseTo(revealDeadline);
      expect(await auctionHouse.getPhase(0)).to.equal(Phase.ENDED);
    });

    it("Assigns unique sequential IDs across multiple auctions, sellers, and NFT contracts", async function () {
      const { seller, otherSeller, nft, auctionHouse, nftAddress, auctionHouseAddress } =
        await deployFixture();

      const AssetNFT = await ethers.getContractFactory("AssetNFT");
      const secondNft = await AssetNFT.deploy();
      await secondNft.waitForDeployment();
      const secondNftAddress = await secondNft.getAddress();

      const cid1 = "ipfs://QmAssetOne";
      const cid2 = "ipfs://QmAssetTwo";
      const cid3 = "ipfs://QmAssetThree";

      await mintAndApprove(nft, seller, auctionHouseAddress, 1, cid1);
      await mintAndApprove(nft, otherSeller, auctionHouseAddress, 2, cid2);
      await mintAndApprove(secondNft, seller, auctionHouseAddress, 1, cid3);

      await auctionHouse
        .connect(seller)
        .createAuction(nftAddress, 1, STARTING_PRICE, MIN_DEPOSIT, 1000n, 500n, cid1);
      await auctionHouse
        .connect(otherSeller)
        .createAuction(
          nftAddress,
          2,
          STARTING_PRICE * 2n,
          MIN_DEPOSIT * 2n,
          2000n,
          800n,
          cid2
        );
      await auctionHouse
        .connect(seller)
        .createAuction(
          secondNftAddress,
          1,
          STARTING_PRICE * 3n,
          MIN_DEPOSIT * 3n,
          3000n,
          900n,
          cid3
        );

      expect(await auctionHouse.getAuctionCount()).to.equal(3n);
      expect(await auctionHouse.nextAuctionId()).to.equal(3n);

      const a0 = await auctionHouse.auctions(0);
      const a1 = await auctionHouse.auctions(1);
      const a2 = await auctionHouse.auctions(2);

      expect(a0.auctionId).to.equal(0n);
      expect(a0.seller).to.equal(seller.address);
      expect(a0.nftAddress).to.equal(nftAddress);
      expect(a0.tokenId).to.equal(1n);
      expect(a0.metadataCID).to.equal(cid1);

      expect(a1.auctionId).to.equal(1n);
      expect(a1.seller).to.equal(otherSeller.address);
      expect(a1.nftAddress).to.equal(nftAddress);
      expect(a1.tokenId).to.equal(2n);
      expect(a1.startingPrice).to.equal(STARTING_PRICE * 2n);
      expect(a1.minDeposit).to.equal(MIN_DEPOSIT * 2n);
      expect(a1.metadataCID).to.equal(cid2);

      expect(a2.auctionId).to.equal(2n);
      expect(a2.seller).to.equal(seller.address);
      expect(a2.nftAddress).to.equal(secondNftAddress);
      expect(a2.tokenId).to.equal(1n);
      expect(a2.startingPrice).to.equal(STARTING_PRICE * 3n);
      expect(a2.metadataCID).to.equal(cid3);

      expect(await nft.ownerOf(1)).to.equal(auctionHouseAddress);
      expect(await nft.ownerOf(2)).to.equal(auctionHouseAddress);
      expect(await secondNft.ownerOf(1)).to.equal(auctionHouseAddress);
    });
  });

  describe("Duplicate Active Listing Prevention", function () {
    it("Rejects listing the same NFT again by the seller or any third party while escrowed", async function () {
      const { seller, thirdParty, nft, auctionHouse, nftAddress, auctionHouseAddress } =
        await deployFixture();
      await mintAndApprove(nft, seller, auctionHouseAddress, 1);

      await auctionHouse
        .connect(seller)
        .createAuction(
          nftAddress,
          1,
          STARTING_PRICE,
          MIN_DEPOSIT,
          COMMIT_DURATION,
          REVEAL_DURATION,
          METADATA_CID
        );

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            nftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "NFTAlreadyEscrowed");

      await expect(
        auctionHouse
          .connect(thirdParty)
          .createAuction(
            nftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "NFTAlreadyEscrowed");

      expect(await auctionHouse.getAuctionCount()).to.equal(1n);
      expect(await nft.ownerOf(1)).to.equal(auctionHouseAddress);
    });
  });

  describe("Input Validation", function () {
    it("Rejects zero address, AuctionHouse address, EOA, and non-ERC721 contracts", async function () {
      const { seller, buyer, auctionHouse, auctionHouseAddress } = await deployFixture();
      const NonERC721Mock = await ethers.getContractFactory("NonERC721Mock");
      const nonNft = await NonERC721Mock.deploy();
      await nonNft.waitForDeployment();
      const nonNftAddress = await nonNft.getAddress();

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            ethers.ZeroAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "InvalidNFTAddress");

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            auctionHouseAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "InvalidNFTAddress");

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            buyer.address,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "InvalidNFTAddress");

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            nonNftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.reverted;

      expect(await auctionHouse.getAuctionCount()).to.equal(0n);
    });

    it("Rejects zero startingPrice, minDeposit, commitDuration, and revealDuration", async function () {
      const { seller, nft, auctionHouse, nftAddress, auctionHouseAddress } = await deployFixture();
      await mintAndApprove(nft, seller, auctionHouseAddress, 1);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            nftAddress,
            1,
            0,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "InvalidStartingPrice");

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            nftAddress,
            1,
            STARTING_PRICE,
            0,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "InvalidMinDeposit");

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(nftAddress, 1, STARTING_PRICE, MIN_DEPOSIT, 0, REVEAL_DURATION, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "InvalidCommitDuration");

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(nftAddress, 1, STARTING_PRICE, MIN_DEPOSIT, COMMIT_DURATION, 0, METADATA_CID)
      ).to.be.revertedWithCustomError(auctionHouse, "InvalidRevealDuration");

      expect(await nft.ownerOf(1)).to.equal(seller.address);
      expect(await auctionHouse.getAuctionCount()).to.equal(0n);
    });

    it("Rejects duration additions that overflow uint256", async function () {
      const { seller, nft, auctionHouse, nftAddress, auctionHouseAddress } = await deployFixture();
      await mintAndApprove(nft, seller, auctionHouseAddress, 1);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            nftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            ethers.MaxUint256,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithPanic(0x11);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            nftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            ethers.MaxUint256,
            METADATA_CID
          )
      ).to.be.revertedWithPanic(0x11);

      expect(await nft.ownerOf(1)).to.equal(seller.address);
      expect(await auctionHouse.getAuctionCount()).to.equal(0n);
    });

    it("Rejects empty and whitespace-only metadataCID values", async function () {
      const { seller, nft, auctionHouse, nftAddress, auctionHouseAddress } = await deployFixture();
      await mintAndApprove(nft, seller, auctionHouseAddress, 1);

      for (const badCid of ["", "   ", "\t\n\r\u000b\u000c "]) {
        await expect(
          auctionHouse
            .connect(seller)
            .createAuction(
              nftAddress,
              1,
              STARTING_PRICE,
              MIN_DEPOSIT,
              COMMIT_DURATION,
              REVEAL_DURATION,
              badCid
            )
        ).to.be.revertedWithCustomError(auctionHouse, "EmptyMetadataCID");
      }

      expect(await nft.ownerOf(1)).to.equal(seller.address);
      expect(await auctionHouse.getAuctionCount()).to.equal(0n);
    });

    it("Rejects non-existent token IDs and getPhase queries for non-existent auctions", async function () {
      const { seller, nft, auctionHouse, nftAddress } = await deployFixture();

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            nftAddress,
            999,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      )
        .to.be.revertedWithCustomError(nft, "ERC721NonexistentToken")
        .withArgs(999);

      await expect(auctionHouse.getPhase(0)).to.be.revertedWith("Auction does not exist");
    });
  });

  describe("Ownership & Approval Enforcement", function () {
    it("Rejects unauthorized callers including approved operators who are not the NFT owner", async function () {
      const { seller, buyer, thirdParty, nft, auctionHouse, nftAddress, auctionHouseAddress } =
        await deployFixture();
      await mintAndApprove(nft, seller, auctionHouseAddress, 1);
      await nft.connect(seller).setApprovalForAll(buyer.address, true);

      await expect(
        auctionHouse
          .connect(thirdParty)
          .createAuction(
            nftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "NotNFTOwner");

      await expect(
        auctionHouse
          .connect(buyer)
          .createAuction(
            nftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "NotNFTOwner");

      expect(await nft.ownerOf(1)).to.equal(seller.address);
      expect(await auctionHouse.getAuctionCount()).to.equal(0n);
    });

    it("Rejects owners who have not approved AuctionHouse, approved another address, or revoked approval", async function () {
      const { seller, thirdParty, nft, auctionHouse, nftAddress, auctionHouseAddress } =
        await deployFixture();
      await nft.connect(seller).mintAsset(seller.address, METADATA_CID);

      // No approval
      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            nftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "NFTNotApproved");

      // Approved a different address
      await nft.connect(seller).approve(thirdParty.address, 1);
      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            nftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "NFTNotApproved");

      // Granted then revoked single-token approval
      await nft.connect(seller).approve(auctionHouseAddress, 1);
      await nft.connect(seller).approve(ethers.ZeroAddress, 1);
      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            nftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "NFTNotApproved");

      // Granted then revoked operator approval
      await nft.connect(seller).setApprovalForAll(auctionHouseAddress, true);
      await nft.connect(seller).setApprovalForAll(auctionHouseAddress, false);
      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            nftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "NFTNotApproved");

      expect(await nft.ownerOf(1)).to.equal(seller.address);
      expect(await auctionHouse.getAuctionCount()).to.equal(0n);
    });
  });

  describe("Failed Transfer Atomicity & Reentrancy Protection", function () {
    it("Reverts with EscrowTransferFailed and leaves no record when transferFrom is a silent no-op", async function () {
      const { seller, auctionHouse, auctionHouseAddress } = await deployFixture();
      const NoOpTransferNFTMock = await ethers.getContractFactory("NoOpTransferNFTMock");
      const mockNft = await NoOpTransferNFTMock.deploy();
      await mockNft.waitForDeployment();
      const mockNftAddress = await mockNft.getAddress();

      await mockNft.mint(seller.address, 1);
      await mockNft.connect(seller).approve(auctionHouseAddress, 1);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            mockNftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "EscrowTransferFailed");

      expect(await mockNft.ownerOf(1)).to.equal(seller.address);
      expect(await auctionHouse.getAuctionCount()).to.equal(0n);
      expect((await auctionHouse.auctions(0)).seller).to.equal(ethers.ZeroAddress);
    });

    it("Leaves no auction record when transferFrom reverts", async function () {
      const { seller, auctionHouse, auctionHouseAddress } = await deployFixture();
      const RevertingTransferNFTMock = await ethers.getContractFactory("RevertingTransferNFTMock");
      const mockNft = await RevertingTransferNFTMock.deploy();
      await mockNft.waitForDeployment();
      const mockNftAddress = await mockNft.getAddress();

      await mockNft.mint(seller.address, 1);
      await mockNft.connect(seller).approve(auctionHouseAddress, 1);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            mockNftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWith("Mock transfer reverted");

      expect(await mockNft.ownerOf(1)).to.equal(seller.address);
      expect(await auctionHouse.getAuctionCount()).to.equal(0n);
      expect((await auctionHouse.auctions(0)).seller).to.equal(ethers.ZeroAddress);
    });

    it("Blocks reentrant createAuction calls via OpenZeppelin ReentrancyGuard", async function () {
      const { seller, auctionHouse, auctionHouseAddress } = await deployFixture();
      const ReentrantNFTMock = await ethers.getContractFactory("ReentrantNFTMock");
      const mockNft = await ReentrantNFTMock.deploy();
      await mockNft.waitForDeployment();
      const mockNftAddress = await mockNft.getAddress();

      await mockNft.mint(seller.address, 1);
      await mockNft.mint(mockNftAddress, 2);
      await mockNft.connect(seller).approve(auctionHouseAddress, 1);
      await mockNft.configureAttack(auctionHouseAddress, 2, true);

      await expect(
        auctionHouse
          .connect(seller)
          .createAuction(
            mockNftAddress,
            1,
            STARTING_PRICE,
            MIN_DEPOSIT,
            COMMIT_DURATION,
            REVEAL_DURATION,
            METADATA_CID
          )
      ).to.be.revertedWithCustomError(auctionHouse, "ReentrancyGuardReentrantCall");

      expect(await mockNft.ownerOf(1)).to.equal(seller.address);
      expect(await mockNft.ownerOf(2)).to.equal(mockNftAddress);
      expect(await auctionHouse.getAuctionCount()).to.equal(0n);
      expect((await auctionHouse.auctions(0)).seller).to.equal(ethers.ZeroAddress);
    });
  });
});
