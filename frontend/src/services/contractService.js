import { ethers } from "ethers";

const MAX_UINT256 = (1n << 256n) - 1n;
const UNSIGNED_INT_PATTERN = /^\d+$/;

/**
 * Safely converts a Wei input (bigint, decimal integer string, or safe integer number)
 * into a non-negative uint256 bigint without losing numerical precision.
 */
export function parseWeiAmount(value, fieldName = "amount") {
  let parsed;

  if (typeof value === "bigint") {
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!UNSIGNED_INT_PATTERN.test(trimmed)) {
      throw new Error(`${fieldName} must be a non-negative integer value in Wei`);
    }
    parsed = BigInt(trimmed);
  } else if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(`${fieldName} must be a whole integer value in Wei`);
    }
    if (!Number.isSafeInteger(value)) {
      throw new Error(
        `${fieldName} exceeds Number.MAX_SAFE_INTEGER; pass a bigint or string to preserve Wei precision`
      );
    }
    parsed = BigInt(value);
  } else {
    throw new Error(`${fieldName} must be a bigint, integer string, or safe integer in Wei`);
  }

  if (parsed < 0n) {
    throw new Error(`${fieldName} cannot be negative`);
  }
  if (parsed > MAX_UINT256) {
    throw new Error(`${fieldName} exceeds uint256 maximum`);
  }

  return parsed;
}

/**
 * Validates that the secret passphrase is a non-empty string.
 */
export function validateSecret(secret) {
  if (typeof secret !== "string" || secret.trim().length === 0) {
    return { valid: false, error: "Secret passphrase must be a non-empty string" };
  }
  return { valid: true, error: null };
}

/**
 * Validates that the bid amount in Wei is greater than or equal to the starting price.
 */
export function validateBidAmount(bidAmountWei, startingPriceWei) {
  let bid;
  let startingPrice;

  try {
    bid = parseWeiAmount(bidAmountWei, "Bid amount");
  } catch (err) {
    return { valid: false, error: err.message };
  }

  try {
    startingPrice = parseWeiAmount(startingPriceWei, "Starting price");
  } catch (err) {
    return { valid: false, error: err.message };
  }

  if (bid < startingPrice) {
    return {
      valid: false,
      error: "Bid amount must be greater than or equal to the starting price",
    };
  }

  return { valid: true, error: null, bidAmountWei: bid, startingPriceWei: startingPrice };
}

/**
 * Validates that the deposit amount in Wei is greater than or equal to the minimum deposit.
 */
export function validateDepositAmount(depositAmountWei, minDepositWei) {
  let deposit;
  let minDeposit;

  try {
    deposit = parseWeiAmount(depositAmountWei, "Deposit amount");
  } catch (err) {
    return { valid: false, error: err.message };
  }

  try {
    minDeposit = parseWeiAmount(minDepositWei, "Minimum deposit");
  } catch (err) {
    return { valid: false, error: err.message };
  }

  if (deposit < minDeposit) {
    return {
      valid: false,
      error: "Deposit amount must be greater than or equal to the minimum required deposit",
    };
  }

  return { valid: true, error: null, depositAmountWei: deposit, minDepositWei: minDeposit };
}

/**
 * Runs all bid commit validations together and returns structured field errors.
 */
export function validateBidInputs({
  bidAmountWei,
  startingPriceWei,
  depositAmountWei,
  minDepositWei,
  secret,
  bidderAddress,
}) {
  const errors = {};

  const secretCheck = validateSecret(secret);
  if (!secretCheck.valid) {
    errors.secret = secretCheck.error;
  }

  const bidCheck = validateBidAmount(bidAmountWei, startingPriceWei);
  if (!bidCheck.valid) {
    errors.bidAmountWei = bidCheck.error;
  }

  const depositCheck = validateDepositAmount(depositAmountWei, minDepositWei);
  if (!depositCheck.valid) {
    errors.depositAmountWei = depositCheck.error;
  }

  if (bidderAddress !== undefined) {
    if (typeof bidderAddress !== "string" || !ethers.isAddress(bidderAddress)) {
      errors.bidderAddress = "Bidder address must be a valid Ethereum address";
    }
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
  };
}

/**
 * Client-side deterministic commitment hash helper.
 * Matches Solidity: keccak256(abi.encodePacked(bidAmountWei, secret, bidderAddress))
 */
export function computeBidCommitment(bidAmountWei, secret, bidderAddress) {
  const normalizedBidAmount = parseWeiAmount(bidAmountWei, "bidAmountWei");

  const secretCheck = validateSecret(secret);
  if (!secretCheck.valid) {
    throw new Error(secretCheck.error);
  }

  if (typeof bidderAddress !== "string" || !ethers.isAddress(bidderAddress)) {
    throw new Error("bidderAddress must be a valid Ethereum address");
  }

  const normalizedAddress = ethers.getAddress(bidderAddress);

  return ethers.solidityPackedKeccak256(
    ["uint256", "string", "address"],
    [normalizedBidAmount, secret, normalizedAddress]
  );
}

// Phase ordering mirrors AuctionHouse.Phase, not AuctionStatus.
const PHASE_NAMES = Object.freeze(["COMMIT", "REVEAL", "ENDED", "SETTLED"]);
const MAX_AUCTION_PAGE_SIZE = 100n;
const AUCTION_READ_BATCH_SIZE = 5;

/** Parse uint256 values without silently rounding JavaScript numbers. */
function parseAuctionUint(value, field) {
  if (
    typeof value !== "bigint" &&
    !(typeof value === "string" && UNSIGNED_INT_PATTERN.test(value.trim())) &&
    !(typeof value === "number" && Number.isSafeInteger(value))
  ) {
    throw new TypeError(`${field} must be a non-negative bigint, decimal integer string, or safe integer`);
  }
  const parsed = BigInt(value);
  if (parsed < 0n || parsed > MAX_UINT256) {
    throw new RangeError(`${field} must be within uint256 range`);
  }
  return parsed;
}

async function readAuctionContract(contract, method, ...args) {
  if (!contract || typeof contract[method] !== "function") {
    throw new TypeError(`AuctionHouse contract must provide ${method}()`);
  }
  try {
    return await contract[method](...args);
  } catch (cause) {
    const target = args.length ? ` for auction ${args[0]}` : "";
    throw new Error(`AuctionHouse ${method}() failed${target}: ${cause?.shortMessage ?? cause?.message ?? String(cause)}`, { cause });
  }
}

/** Convert an on-chain Phase enum value to its stable name. */
export function auctionPhaseName(value) {
  const phase = parseAuctionUint(value, "Auction phase");
  if (phase >= BigInt(PHASE_NAMES.length)) {
    throw new RangeError(`Unknown auction phase: ${phase}`);
  }
  return PHASE_NAMES[Number(phase)];
}

/** Total auctions ever created, including ended and settled auctions. */
export async function getAuctionCount(contract) {
  return parseAuctionUint(await readAuctionContract(contract, "getAuctionCount"), "Auction count");
}

/** The contract, not the client clock, decides the phase. */
export async function getAuctionPhase(contract, auctionId) {
  const id = parseAuctionUint(auctionId, "Auction ID");
  return auctionPhaseName(await readAuctionContract(contract, "getPhase", id));
}

/**
 * Convert the public auctions getter's Ethers Result into an ordinary object.
 * A nonexistent mapping key returns an empty struct rather than reverting.
 */
export async function getAuctionDetails(contract, auctionId) {
  const id = parseAuctionUint(auctionId, "Auction ID");
  const result = await readAuctionContract(contract, "auctions", id);
  if (!result || typeof result !== "object") {
    throw new Error(`Invalid auction data for ID ${id}`);
  }
  const field = (name, index) => result[name] ?? result[index];
  const seller = field("seller", 1);
  if (seller === ethers.ZeroAddress) {
    throw new RangeError(`Auction ${id} does not exist`);
  }
  if (!ethers.isAddress(seller) || parseAuctionUint(field("auctionId", 0), "Returned auction ID") !== id) {
    throw new Error(`Invalid auction data for ID ${id}`);
  }

  return {
    auctionId: id,
    seller,
    nftAddress: field("nftAddress", 2),
    tokenId: parseAuctionUint(field("tokenId", 3), "Token ID"),
    metadataCID: field("metadataCID", 4),
    startingPrice: parseAuctionUint(field("startingPrice", 5), "Starting price"),
    minDeposit: parseAuctionUint(field("minDeposit", 6), "Minimum deposit"),
    commitDeadline: parseAuctionUint(field("commitDeadline", 7), "Commit deadline"),
    revealDeadline: parseAuctionUint(field("revealDeadline", 8), "Reveal deadline"),
    highestBidder: field("highestBidder", 9),
    highestBid: parseAuctionUint(field("highestBid", 10), "Highest bid"),
    status: parseAuctionUint(field("status", 11), "Auction status"),
  };
}

/**
 * Read at most 100 auctions in zero-based ID order, using one count query and
 * at most five concurrent auction reads (two RPC calls per auction).
 * Reject on any failed read instead of silently returning an incomplete page.
 * nextOffset is null when all currently known auctions have been read.
 */
export async function getAuctionSummaries(contract, { offset = 0n, limit = 20n } = {}) {
  const start = parseAuctionUint(offset, "Offset");
  const size = parseAuctionUint(limit, "Limit");
  if (size === 0n || size > MAX_AUCTION_PAGE_SIZE) {
    throw new RangeError(`Limit must be between 1 and ${MAX_AUCTION_PAGE_SIZE}`);
  }
  const total = await getAuctionCount(contract);
  const end = start >= total ? start : start + (size < total - start ? size : total - start);
  const auctions = [];
  for (let cursor = start; cursor < end;) {
    const batch = [];
    for (let i = 0; i < AUCTION_READ_BATCH_SIZE && cursor < end; i++, cursor++) {
      const id = cursor;
      batch.push((async () => {
        const [details, phase] = await Promise.all([
          getAuctionDetails(contract, id),
          getAuctionPhase(contract, id),
        ]);
        return { ...details, phase };
      })());
    }
    auctions.push(...await Promise.all(batch));
  }
  return { total, offset: start, auctions, nextOffset: end < total ? end : null };
}
