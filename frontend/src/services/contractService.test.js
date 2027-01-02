import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Interface } from "ethers";
import {
  auctionPhaseName,
  getAuctionCount,
  getAuctionDetails,
  getAuctionPhase,
  getAuctionSummaries,
  computeBidCommitment,
  parseWeiAmount,
  validateSecret,
  validateBidAmount,
  validateDepositAmount,
  validateBidInputs,
} from "./contractService.js";

// Reference hashes verified on-chain via contracts/contracts/CommitmentHashVerifier.sol
// using keccak256(abi.encodePacked(uint256 bidAmountWei, string secret, address bidderAddress)).
const SOLIDITY_VERIFIED_VECTORS = [
  {
    label: "standard 1.5 ETH bid",
    bidAmountWei: 1500000000000000000n,
    bidAmountStr: "1500000000000000000",
    secret: "my-secret-passphrase-2026",
    bidderAddress: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    expectedHash: "0x4c65fead176773af5a248a41cce057e6841b8162220c128bb531af71e3e5eeef",
  },
  {
    label: "high-precision Wei exceeding Number.MAX_SAFE_INTEGER",
    bidAmountWei: 12345678901234567890123456789n,
    bidAmountStr: "12345678901234567890123456789",
    secret: "ultra-precise-bid!",
    bidderAddress: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
    expectedHash: "0xd6f193c47a3855d5764b41820ff637f54c88343cfc39dab320d4700150255551",
  },
  {
    label: "zero Wei edge case",
    bidAmountWei: 0n,
    bidAmountStr: "0",
    secret: "zero-bid-secret",
    bidderAddress: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    expectedHash: "0xfa15c6ce00657b35a6bd821550d9b548aa88fc6b8cf13c619473109524b981f1",
  },
  {
    label: "unicode and special characters in secret",
    bidAmountWei: 500000000000000000n,
    bidAmountStr: "500000000000000000",
    secret: "s3cr3t-🚀-p@ssphrase!",
    bidderAddress: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
    expectedHash: "0x160dc4a38fad1ec417bbd0e70fff87e219c95cbe67017e4b2b3639cbe94d6345",
  },
];

describe("computeBidCommitment", () => {
  for (const vector of SOLIDITY_VERIFIED_VECTORS) {
    it(`matches Solidity keccak256(abi.encodePacked(...)) byte-for-byte for ${vector.label}`, () => {
      const fromBigInt = computeBidCommitment(
        vector.bidAmountWei,
        vector.secret,
        vector.bidderAddress
      );
      const fromString = computeBidCommitment(
        vector.bidAmountStr,
        vector.secret,
        vector.bidderAddress
      );

      assert.equal(fromBigInt, vector.expectedHash);
      assert.equal(fromString, vector.expectedHash);
      assert.match(fromBigInt, /^0x[0-9a-f]{64}$/);
    });
  }

  it("is deterministic across repeated calls with identical inputs", () => {
    const v = SOLIDITY_VERIFIED_VECTORS[0];
    const hash1 = computeBidCommitment(v.bidAmountWei, v.secret, v.bidderAddress);
    const hash2 = computeBidCommitment(v.bidAmountWei, v.secret, v.bidderAddress);
    assert.equal(hash1, hash2);
  });

  it("produces identical hashes for checksummed and lowercase bidder addresses", () => {
    const v = SOLIDITY_VERIFIED_VECTORS[0];
    const checksummed = computeBidCommitment(v.bidAmountWei, v.secret, v.bidderAddress);
    const lowercase = computeBidCommitment(v.bidAmountWei, v.secret, v.bidderAddress.toLowerCase());
    assert.equal(checksummed, lowercase);
  });

  it("produces different hashes when bid amount, secret, or bidder changes", () => {
    const v = SOLIDITY_VERIFIED_VECTORS[0];
    const base = computeBidCommitment(v.bidAmountWei, v.secret, v.bidderAddress);

    assert.notEqual(computeBidCommitment(v.bidAmountWei + 1n, v.secret, v.bidderAddress), base);
    assert.notEqual(computeBidCommitment(v.bidAmountWei, `${v.secret}!`, v.bidderAddress), base);
    assert.notEqual(
      computeBidCommitment(v.bidAmountWei, v.secret, "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"),
      base
    );
  });

  it("rejects unsafe JS numbers that would lose Wei precision", () => {
    const unsafeNumber = 1500000000000000000; // > Number.MAX_SAFE_INTEGER
    assert.throws(
      () => computeBidCommitment(unsafeNumber, "secret", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"),
      /MAX_SAFE_INTEGER/
    );
  });

  it("rejects empty secret, negative amounts, floats, and invalid addresses", () => {
    const validAddr = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
    assert.throws(() => computeBidCommitment(1000n, "", validAddr), /Secret passphrase/);
    assert.throws(() => computeBidCommitment(1000n, "   ", validAddr), /Secret passphrase/);
    assert.throws(() => computeBidCommitment(-1n, "secret", validAddr), /cannot be negative/);
    assert.throws(() => computeBidCommitment(1.5, "secret", validAddr), /whole integer/);
    assert.throws(() => computeBidCommitment(1000n, "secret", "0xinvalid"), /valid Ethereum address/);
  });
});

describe("parseWeiAmount", () => {
  it("parses bigint, integer strings, and safe integers accurately", () => {
    assert.equal(parseWeiAmount(0), 0n);
    assert.equal(parseWeiAmount(1000), 1000n);
    assert.equal(parseWeiAmount("  999999999999999999999  "), 999999999999999999999n);
    assert.equal(parseWeiAmount(42n), 42n);
  });

  it("rejects negative, fractional, non-numeric, and overflow values", () => {
    assert.throws(() => parseWeiAmount(-5n), /cannot be negative/);
    assert.throws(() => parseWeiAmount("-5"), /non-negative integer/);
    assert.throws(() => parseWeiAmount("1.25"), /non-negative integer/);
    assert.throws(() => parseWeiAmount(NaN), /whole integer/);
    assert.throws(() => parseWeiAmount((1n << 256n)), /uint256 maximum/);
  });
});

describe("validation helpers", () => {
  it("validateSecret accepts non-empty strings and rejects empty or non-string values", () => {
    assert.equal(validateSecret("my-passphrase").valid, true);
    assert.equal(validateSecret("").valid, false);
    assert.equal(validateSecret("   \t\n ").valid, false);
    assert.equal(validateSecret(null).valid, false);
    assert.equal(validateSecret(12345).valid, false);
  });

  it("validateBidAmount enforces bidAmountWei >= startingPriceWei in Wei", () => {
    assert.equal(validateBidAmount(1000000000000000000n, 1000000000000000000n).valid, true);
    assert.equal(validateBidAmount("2000000000000000000", "1000000000000000000").valid, true);

    const tooLow = validateBidAmount("999999999999999999", "1000000000000000000");
    assert.equal(tooLow.valid, false);
    assert.match(tooLow.error, /starting price/i);

    assert.equal(validateBidAmount(-1n, 0n).valid, false);
    assert.equal(validateBidAmount(100n, "bad").valid, false);
  });

  it("validateDepositAmount enforces depositAmountWei >= minDepositWei in Wei", () => {
    assert.equal(validateDepositAmount(100000000000000000n, 100000000000000000n).valid, true);
    assert.equal(validateDepositAmount("250000000000000000", "100000000000000000").valid, true);

    const tooLow = validateDepositAmount("99999999999999999", "100000000000000000");
    assert.equal(tooLow.valid, false);
    assert.match(tooLow.error, /minimum required deposit/i);

    assert.equal(validateDepositAmount("abc", 0n).valid, false);
  });

  it("validateBidInputs aggregates all checks cleanly", () => {
    const validResult = validateBidInputs({
      bidAmountWei: "1500000000000000000",
      startingPriceWei: "1000000000000000000",
      depositAmountWei: "200000000000000000",
      minDepositWei: "100000000000000000",
      secret: "valid-secret",
      bidderAddress: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    });
    assert.equal(validResult.valid, true);
    assert.deepEqual(validResult.errors, {});

    const invalidResult = validateBidInputs({
      bidAmountWei: "500",
      startingPriceWei: "1000",
      depositAmountWei: "50",
      minDepositWei: "100",
      secret: "   ",
      bidderAddress: "not-an-address",
    });
    assert.equal(invalidResult.valid, false);
    assert.ok(invalidResult.errors.secret);
    assert.ok(invalidResult.errors.bidAmountWei);
    assert.ok(invalidResult.errors.depositAmountWei);
    assert.ok(invalidResult.errors.bidderAddress);
  });
});

describe("Auction read helpers", () => {
  const seller = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
  const zeroAddress = "0x0000000000000000000000000000000000000000";
  const huge = 12345678901234567890123456789n;

  function auction(id) {
    return {
      auctionId: id,
      seller,
      nftAddress: seller,
      tokenId: huge,
      metadataCID: "ipfs://test-metadata",
      startingPrice: huge,
      minDeposit: huge + 1n,
      commitDeadline: 2000000000n,
      revealDeadline: 2000001000n,
      highestBidder: zeroAddress,
      highestBid: 0n,
      status: 0n,
    };
  }

  function mockAuctionHouse(count = 3n) {
    const calls = { count: 0, details: [], phase: [] };
    const contract = {
      async getAuctionCount() { calls.count++; return count; },
      async auctions(id) {
        calls.details.push(id);
        return id < count ? auction(id) : { ...auction(0n), seller: zeroAddress };
      },
      async getPhase(id) {
        calls.phase.push(id);
        if (id >= count) throw new Error("Auction does not exist");
        return id % 4n;
      },
    };
    return { contract, calls };
  }

  it("converts every Solidity phase including SETTLED", () => {
    for (const [value, name] of ["COMMIT", "REVEAL", "ENDED", "SETTLED"].entries()) {
      assert.equal(auctionPhaseName(BigInt(value)), name);
      assert.equal(auctionPhaseName(String(value)), name);
      assert.equal(auctionPhaseName(value), name);
    }
    for (const value of [-1n, 4n, 1.5, null, "REVEAL"]) {
      assert.throws(() => auctionPhaseName(value));
    }
  });

  it("reads the total count with no precision loss", async () => {
    const { contract, calls } = mockAuctionHouse(huge);
    assert.equal(await getAuctionCount(contract), huge);
    assert.equal(calls.count, 1);
  });

  it("supports auction ID zero and uses the contract's phase rather than local time", async () => {
    const { contract, calls } = mockAuctionHouse(4n);
    assert.equal(await getAuctionPhase(contract, 0), "COMMIT");
    assert.equal(await getAuctionPhase(contract, "1"), "REVEAL");
    assert.equal(await getAuctionPhase(contract, 2n), "ENDED");
    assert.equal(await getAuctionPhase(contract, 3n), "SETTLED");
    assert.deepEqual(calls.phase, [0n, 1n, 2n, 3n]);
    assert.equal(calls.count, 0);
  });

  it("reads all getter fields and keeps large values as bigints", async () => {
    const { contract, calls } = mockAuctionHouse(huge + 1n);
    assert.deepEqual(await getAuctionDetails(contract, huge.toString()), auction(huge));
    assert.deepEqual(await getAuctionDetails(contract, 0), auction(0n));
    assert.deepEqual(calls.details, [huge, 0n]);
    assert.equal(calls.count, 0);
  });

  it("reads an actual Ethers v6 decoded public getter result", async () => {
    const abi = new Interface([
      "function auctions(uint256) view returns (uint256 auctionId, address seller, address nftAddress, uint256 tokenId, string metadataCID, uint256 startingPrice, uint256 minDeposit, uint256 commitDeadline, uint256 revealDeadline, address highestBidder, uint256 highestBid, uint8 status)",
    ]);
    const result = abi.decodeFunctionResult(
      "auctions",
      abi.encodeFunctionResult("auctions", Object.values(auction(0n)))
    );
    assert.deepEqual(await getAuctionDetails({ async auctions() { return result; } }, 0n), auction(0n));
  });

  it("accepts positional ABI tuples as well as named getter results", async () => {
    const contract = { async auctions(id) { return Object.values(auction(id)); } };
    assert.deepEqual(await getAuctionDetails(contract, 0n), auction(0n));
  });

  it("rejects malformed, unsafe, negative and overflowing IDs before calling the contract", async () => {
    const { contract, calls } = mockAuctionHouse();
    const invalid = [-1, -1n, 1.1, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "", "abc", "1e3", null, undefined, true, 1n << 256n];
    for (const id of invalid) {
      await assert.rejects(getAuctionDetails(contract, id), /Auction ID/);
      await assert.rejects(getAuctionPhase(contract, id), /Auction ID/);
    }
    assert.deepEqual(calls.details, []);
    assert.deepEqual(calls.phase, []);
  });

  it("rejects nonexistent identifiers from both public getter and phase call", async () => {
    const { contract } = mockAuctionHouse(1n);
    await assert.rejects(getAuctionDetails(contract, 1n), /does not exist/);
    await assert.rejects(getAuctionPhase(contract, 1n), /does not exist/);
    const empty = mockAuctionHouse(0n).contract;
    await assert.rejects(getAuctionDetails(empty, 0n), /does not exist/);
    await assert.rejects(getAuctionPhase(empty, 0n), /does not exist/);
  });

  it("does not confuse a different returned auction ID with the requested one", async () => {
    const contract = { async auctions() { return auction(1n); } };
    await assert.rejects(getAuctionDetails(contract, 0n), /Invalid auction data/);
  });

  it("returns ordered summaries, reads count once and stops at the final auction", async () => {
    const { contract, calls } = mockAuctionHouse(5n);
    const page = await getAuctionSummaries(contract, { offset: 1n, limit: 2 });
    assert.equal(page.total, 5n);
    assert.equal(page.offset, 1n);
    assert.equal(page.nextOffset, 3n);
    assert.deepEqual(page.auctions.map(a => [a.auctionId, a.phase]), [[1n, "REVEAL"], [2n, "ENDED"]]);
    assert.equal(page.auctions[0].startingPrice, huge);
    assert.equal(calls.count, 1);
    assert.deepEqual(calls.details, [1n, 2n]);
    assert.deepEqual(calls.phase, [1n, 2n]);
    const last = await getAuctionSummaries(contract, { offset: page.nextOffset, limit: 20 });
    assert.deepEqual(last.auctions.map(a => a.auctionId), [3n, 4n]);
    assert.equal(last.nextOffset, null);
    assert.deepEqual(calls.details, [1n, 2n, 3n, 4n]);
  });

  it("keeps very large offsets and IDs exact", async () => {
    const { contract } = mockAuctionHouse(huge + 2n);
    const page = await getAuctionSummaries(contract, { offset: huge.toString(), limit: "10" });
    assert.deepEqual(page.auctions.map(a => a.auctionId), [huge, huge + 1n]);
    assert.equal(page.nextOffset, null);
  });

  it("returns an empty page for an empty contract or offset beyond the end", async () => {
    for (const [count, offset] of [[0n, 0n], [3n, 3n], [3n, 9n]]) {
      const { contract, calls } = mockAuctionHouse(count);
      const page = await getAuctionSummaries(contract, { offset });
      assert.deepEqual(page, { total: count, offset, auctions: [], nextOffset: null });
      assert.equal(calls.count, 1);
      assert.deepEqual(calls.details, []);
      assert.deepEqual(calls.phase, []);
    }
  });

  it("defaults to a 20-auction page and bounds the limit", async () => {
    const { contract, calls } = mockAuctionHouse(30n);
    for (const options of [{ limit: 0 }, { limit: 101 }, { limit: -1 }, { offset: -1 }, { offset: 1.2 }]) {
      await assert.rejects(getAuctionSummaries(contract, options));
    }
    assert.equal(calls.count, 0);
    const page = await getAuctionSummaries(contract);
    assert.equal(page.auctions.length, 20);
    assert.equal(page.nextOffset, 20n);
    assert.equal(calls.count, 1);
  });

  it("limits simultaneous getter and phase calls while preserving order", async () => {
    const { contract } = mockAuctionHouse(16n);
    let active = 0;
    let peak = 0;
    for (const method of ["auctions", "getPhase"]) {
      const original = contract[method].bind(contract);
      contract[method] = async (...args) => {
        active++;
        peak = Math.max(peak, active);
        try {
          await new Promise(resolve => setTimeout(resolve, Number(args[0] % 3n)));
          return await original(...args);
        } finally {
          active--;
        }
      };
    }
    const page = await getAuctionSummaries(contract);
    assert.deepEqual(page.auctions.map(a => a.auctionId), Array.from({ length: 16 }, (_, i) => BigInt(i)));
    assert.ok(peak <= 10);
    assert.equal(active, 0);
  });

  it("preserves failed contract calls as causes and does not silently return partial pages", async () => {
    const failure = new Error("RPC unavailable");
    const { contract } = mockAuctionHouse(4n);
    contract.getPhase = async id => {
      if (id === 1n) throw failure;
      return 0n;
    };
    await assert.rejects(getAuctionPhase(contract, 1n), err => err.cause === failure && /auction 1/.test(err.message));
    await assert.rejects(getAuctionSummaries(contract, { limit: 4 }), err => err.cause === failure);
    contract.auctions = async () => { throw failure; };
    await assert.rejects(getAuctionDetails(contract, 0n), err => err.cause === failure);
    contract.getAuctionCount = async () => { throw failure; };
    await assert.rejects(getAuctionCount(contract), err => err.cause === failure);
    await assert.rejects(getAuctionCount({}), /must provide getAuctionCount/);
  });
});
