import { indexer, BigDecimal } from "envio";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
// const HOUR = 3600;  // COMMENTED OUT: HourlySnapshot removed
const DAY = 86400;
// const WEEK = 604800;  // COMMENTED OUT: WeeklySnapshot removed

// Threshold for balance snapshots: only snapshot when balance changes by >0.1%
// or crosses a round-number boundary, or goes to/from zero.
// Configurable via env var for mainnet (e.g., SNAPSHOT_THRESHOLD_BPS=100 for 1%)
const BALANCE_CHANGE_THRESHOLD_BPS = BigInt(process.env.SNAPSHOT_THRESHOLD_BPS ?? "10"); // 0.1% = 10 bps

// Round-number boundaries for snapshot triggers (in token base units, assuming 6 decimals)
const ROUND_BOUNDARIES = [
  10_000n * 1_000_000n,   // 10k tokens
  100_000n * 1_000_000n,  // 100k tokens
  1_000_000n * 1_000_000n, // 1M tokens
  10_000_000n * 1_000_000n, // 10M tokens
];

function getAccountId(chainId: number, token: string, address: string): string {
  return `${chainId}-${token}-${address}`;
}

/**
 * Determine if a balance change warrants a snapshot.
 * Always snapshot when:
 * - Balance goes to zero (account emptied)
 * - Balance comes from zero (account funded)
 * - Balance changes by >threshold% of the previous balance
 * - Balance crosses a round-number boundary
 */
function shouldSnapshot(oldBalance: bigint, newBalance: bigint): boolean {
  // Always snapshot zero transitions
  if (oldBalance === 0n || newBalance === 0n) return true;

  // Check percentage change: |change| * 10000 > oldBalance * threshold
  const change = newBalance > oldBalance ? newBalance - oldBalance : oldBalance - newBalance;
  if (change * 10000n > (oldBalance < 0n ? -oldBalance : oldBalance) * BALANCE_CHANGE_THRESHOLD_BPS) {
    return true;
  }

  // Check if crossed any round-number boundary
  for (const boundary of ROUND_BOUNDARIES) {
    if ((oldBalance < boundary && newBalance >= boundary) ||
        (oldBalance >= boundary && newBalance < boundary)) {
      return true;
    }
  }

  return false;
}

/**
 * Compute velocity as volume / supply. Returns BigDecimal.
 * Returns 0 if supply is zero.
 */
function computeVelocity(volume: bigint, supply: bigint): BigDecimal {
  if (supply === 0n) return new BigDecimal(0);
  return new BigDecimal(volume.toString()).dividedBy(new BigDecimal(supply.toString()));
}

/**
 * Track a unique address for a time period. Returns true if this is
 * the first time the address appeared in this period (new unique).
 */
async function trackUnique(
  entity: { get: (id: string) => Promise<{ id: string } | undefined>; set: (v: { id: string }) => void },
  id: string,
): Promise<boolean> {
  const existing = await entity.get(id);
  if (existing) return false;
  entity.set({ id });
  return true;
}

indexer.onEvent(
  { contract: "ERC20", event: "Transfer" },
  async ({ event, context }) => {
  const chainId = event.chainId;
  const token = event.srcAddress;
  const from = event.params.from;
  const to = event.params.to;
  const value = event.params.value;
  const blockNumber = event.block.number;
  const ts = event.block.timestamp;

  const isMint = from === ZERO_ADDRESS;
  const isBurn = to === ZERO_ADDRESS;
  // const transferType = isMint ? "MINT" : isBurn ? "BURN" : "TRANSFER";  // COMMENTED OUT: Transfer entity removed

  // --- COMMENTED OUT: Transfer entity (largest table, ~25-35% of DB) ---
  // context.Transfer.set({
  //   id: `${chainId}_${token}_${blockNumber}_${event.logIndex}`,
  //   chainId,
  //   token,
  //   blockNumber,
  //   blockTimestamp: ts,
  //   logIndex: event.logIndex,
  //   txHash: event.transaction.hash,
  //   from,
  //   to,
  //   value,
  //   transferType,
  // });

  // --- Track holder count changes ---
  let holderDelta = 0;

  // 1. Update sender Account (skip for mints)
  if (!isMint) {
    const senderId = getAccountId(chainId, token, from);
    const sender = await context.Account.get(senderId);
    const oldBalance = sender?.balance ?? 0n;
    const newBalance = oldBalance - value;

    if (oldBalance !== 0n && newBalance === 0n) holderDelta--;
    if (oldBalance === 0n && newBalance !== 0n) holderDelta++;

    if (sender) {
      context.Account.set({
        ...sender,
        balance: newBalance,
        totalVolumeOut: sender.totalVolumeOut + value,
        transfersOut: sender.transfersOut + 1,
        // lastActiveBlock: blockNumber,  // COMMENTED OUT: not queried by frontend
        lastActiveTimestamp: ts,
      });
    } else {
      context.Account.set({
        id: senderId,
        chainId,
        token,
        address: from,
        balance: newBalance,
        totalVolumeIn: 0n,
        totalVolumeOut: value,
        transfersIn: 0,
        transfersOut: 1,
        // firstSeenBlock: blockNumber,  // COMMENTED OUT: not queried by frontend
        firstSeenTimestamp: ts,
        // lastActiveBlock: blockNumber,  // COMMENTED OUT: not queried by frontend
        lastActiveTimestamp: ts,
      });
    }

    // Threshold-based balance snapshot for sender
    if (shouldSnapshot(oldBalance, newBalance)) {
      context.AccountBalanceSnapshot.set({
        id: `${chainId}-${token}-${from}-${blockNumber}-${event.logIndex}`,
        chainId,
        token,
        account: from,
        blockNumber,
        blockTimestamp: ts,
        balance: newBalance,
        balanceChange: 0n - value,
        txHash: event.transaction.hash,
      });
    }
  }

  // 2. Update receiver Account (skip for burns)
  if (!isBurn) {
    const receiverId = getAccountId(chainId, token, to);
    const receiver = await context.Account.get(receiverId);
    const oldBalance = receiver?.balance ?? 0n;
    const newBalance = oldBalance + value;

    if (oldBalance !== 0n && newBalance === 0n) holderDelta--;
    if (oldBalance === 0n && newBalance !== 0n) holderDelta++;

    if (receiver) {
      context.Account.set({
        ...receiver,
        balance: newBalance,
        totalVolumeIn: receiver.totalVolumeIn + value,
        transfersIn: receiver.transfersIn + 1,
        // lastActiveBlock: blockNumber,  // COMMENTED OUT: not queried by frontend
        lastActiveTimestamp: ts,
      });
    } else {
      context.Account.set({
        id: receiverId,
        chainId,
        token,
        address: to,
        balance: newBalance,
        totalVolumeIn: value,
        totalVolumeOut: 0n,
        transfersIn: 1,
        transfersOut: 0,
        // firstSeenBlock: blockNumber,  // COMMENTED OUT: not queried by frontend
        firstSeenTimestamp: ts,
        // lastActiveBlock: blockNumber,  // COMMENTED OUT: not queried by frontend
        lastActiveTimestamp: ts,
      });
    }

    // Threshold-based balance snapshot for receiver
    if (shouldSnapshot(oldBalance, newBalance)) {
      context.AccountBalanceSnapshot.set({
        id: `${chainId}-${token}-${to}-${blockNumber}-${event.logIndex}`,
        chainId,
        token,
        account: to,
        blockNumber,
        blockTimestamp: ts,
        balance: newBalance,
        balanceChange: value,
        txHash: event.transaction.hash,
      });
    }
  }

  // 3. Update TokenSupply
  const supplyId = `${chainId}-${token}-supply`;
  const supply = await context.TokenSupply.get(supplyId);
  const mintVal = isMint ? value : 0n;
  const burnVal = isBurn ? value : 0n;

  let currentTotalSupply: bigint;
  if (supply) {
    currentTotalSupply = supply.totalSupply + mintVal - burnVal;
    context.TokenSupply.set({
      ...supply,
      totalSupply: currentTotalSupply,
      totalMinted: supply.totalMinted + mintVal,
      totalBurned: supply.totalBurned + burnVal,
      allTimeVolume: supply.allTimeVolume + value,
      holderCount: supply.holderCount + holderDelta,
      mintCount: supply.mintCount + (isMint ? 1 : 0),
      burnCount: supply.burnCount + (isBurn ? 1 : 0),
      transferCount: supply.transferCount + 1,
      lastUpdatedBlock: blockNumber,
      lastUpdatedTimestamp: ts,
    });
  } else {
    currentTotalSupply = mintVal - burnVal;
    context.TokenSupply.set({
      id: supplyId,
      chainId,
      token,
      totalSupply: currentTotalSupply,
      totalMinted: mintVal,
      totalBurned: burnVal,
      allTimeVolume: value,
      holderCount: holderDelta,
      mintCount: isMint ? 1 : 0,
      burnCount: isBurn ? 1 : 0,
      transferCount: 1,
      lastUpdatedBlock: blockNumber,
      lastUpdatedTimestamp: ts,
    });
  }

  // --- Unique address tracking per day ---
  const dayId = Math.floor(ts / DAY);

  let dailyUniques = 0;

  const addresses: string[] = [];
  if (!isMint) addresses.push(from);
  if (!isBurn) addresses.push(to);

  for (const addr of addresses) {
    if (await trackUnique(context.DailyActiveAddress, `${chainId}-${token}-${dayId}-${addr}`))
      dailyUniques++;
    // --- COMMENTED OUT: WeeklyActiveAddress tracking (WeeklySnapshot removed) ---
    // if (await trackUnique(context.WeeklyActiveAddress, `${chainId}-${token}-${weekId}-${addr}`))
    //   weeklyUniques++;
  }

  // --- COMMENTED OUT: HourlySnapshot (not used by frontend, saves 1 read + 1 write/event) ---
  // const hourId = Math.floor(ts / HOUR);
  // const hourlyId = `${chainId}-${token}-${hourId}`;
  // const hourly = await context.HourlySnapshot.get(hourlyId);
  // if (hourly) {
  //   context.HourlySnapshot.set({
  //     ...hourly,
  //     volume: hourly.volume + value,
  //     transferCount: hourly.transferCount + 1,
  //     mintVolume: hourly.mintVolume + mintVal,
  //     burnVolume: hourly.burnVolume + burnVal,
  //     netMintBurnFlow: hourly.netMintBurnFlow + netFlow,
  //     mintCount: hourly.mintCount + (isMint ? 1 : 0),
  //     burnCount: hourly.burnCount + (isBurn ? 1 : 0),
  //     endOfHourSupply: currentTotalSupply,
  //     lastBlockOfHour: blockNumber,
  //   });
  // } else {
  //   context.HourlySnapshot.set({
  //     id: hourlyId,
  //     chainId,
  //     token,
  //     hourId,
  //     hourStartTimestamp: hourId * HOUR,
  //     volume: value,
  //     transferCount: 1,
  //     mintVolume: mintVal,
  //     burnVolume: burnVal,
  //     netMintBurnFlow: netFlow,
  //     mintCount: isMint ? 1 : 0,
  //     burnCount: isBurn ? 1 : 0,
  //     endOfHourSupply: currentTotalSupply,
  //     firstBlockOfHour: blockNumber,
  //     lastBlockOfHour: blockNumber,
  //   });
  // }

  // 4. DailySnapshot (trimmed — only fields used by frontend)
  const dailyId = `${chainId}-${token}-${dayId}`;
  const daily = await context.DailySnapshot.get(dailyId);
  if (daily) {
    const updatedVolume = daily.dailyVolume + value;
    context.DailySnapshot.set({
      ...daily,
      dailyVolume: updatedVolume,
      dailyTransferCount: daily.dailyTransferCount + 1,
      // dailyMintVolume: daily.dailyMintVolume + mintVal,   // COMMENTED OUT: not queried
      // dailyBurnVolume: daily.dailyBurnVolume + burnVal,   // COMMENTED OUT: not queried
      // netMintBurnFlow: daily.netMintBurnFlow + netFlow,   // COMMENTED OUT: not queried
      // dailyMintCount: daily.dailyMintCount + (isMint ? 1 : 0),  // COMMENTED OUT: not queried
      // dailyBurnCount: daily.dailyBurnCount + (isBurn ? 1 : 0),  // COMMENTED OUT: not queried
      uniqueActiveAddresses: daily.uniqueActiveAddresses + dailyUniques,
      // newAddressCount: daily.newAddressCount + newAddresses,  // COMMENTED OUT: not queried
      endOfDaySupply: currentTotalSupply,
      velocity: computeVelocity(updatedVolume, currentTotalSupply),
      // lastBlockOfDay: blockNumber,  // COMMENTED OUT: not queried
    });
  } else {
    context.DailySnapshot.set({
      id: dailyId,
      chainId,
      token,
      dayId,
      dayStartTimestamp: dayId * DAY,
      dailyVolume: value,
      dailyTransferCount: 1,
      // dailyMintVolume: mintVal,           // COMMENTED OUT: not queried
      // dailyBurnVolume: burnVal,           // COMMENTED OUT: not queried
      // netMintBurnFlow: netFlow,           // COMMENTED OUT: not queried
      // dailyMintCount: isMint ? 1 : 0,    // COMMENTED OUT: not queried
      // dailyBurnCount: isBurn ? 1 : 0,    // COMMENTED OUT: not queried
      uniqueActiveAddresses: dailyUniques,
      // newAddressCount: newAddresses,      // COMMENTED OUT: not queried
      endOfDaySupply: currentTotalSupply,
      velocity: computeVelocity(value, currentTotalSupply),
      // firstBlockOfDay: blockNumber,       // COMMENTED OUT: not queried
      // lastBlockOfDay: blockNumber,        // COMMENTED OUT: not queried
    });
  }

  // --- COMMENTED OUT: WeeklySnapshot (not used by frontend, saves 1 read + 1 write + BigDecimal/event) ---
  // const weekId = Math.floor(ts / WEEK);
  // const weeklyId = `${chainId}-${token}-${weekId}`;
  // const weekly = await context.WeeklySnapshot.get(weeklyId);
  // if (weekly) {
  //   const updatedVolume = weekly.weeklyVolume + value;
  //   context.WeeklySnapshot.set({
  //     ...weekly,
  //     weeklyVolume: updatedVolume,
  //     weeklyTransferCount: weekly.weeklyTransferCount + 1,
  //     weeklyMintVolume: weekly.weeklyMintVolume + mintVal,
  //     weeklyBurnVolume: weekly.weeklyBurnVolume + burnVal,
  //     netMintBurnFlow: weekly.netMintBurnFlow + netFlow,
  //     weeklyMintCount: weekly.weeklyMintCount + (isMint ? 1 : 0),
  //     weeklyBurnCount: weekly.weeklyBurnCount + (isBurn ? 1 : 0),
  //     uniqueActiveAddresses: weekly.uniqueActiveAddresses + weeklyUniques,
  //     endOfWeekSupply: currentTotalSupply,
  //     velocity: computeVelocity(updatedVolume, currentTotalSupply),
  //     lastBlockOfWeek: blockNumber,
  //   });
  // } else {
  //   context.WeeklySnapshot.set({
  //     id: weeklyId,
  //     chainId,
  //     token,
  //     weekId,
  //     weekStartTimestamp: weekId * WEEK,
  //     weeklyVolume: value,
  //     weeklyTransferCount: 1,
  //     weeklyMintVolume: mintVal,
  //     weeklyBurnVolume: burnVal,
  //     netMintBurnFlow: netFlow,
  //     weeklyMintCount: isMint ? 1 : 0,
  //     weeklyBurnCount: isBurn ? 1 : 0,
  //     uniqueActiveAddresses: weeklyUniques,
  //     endOfWeekSupply: currentTotalSupply,
  //     velocity: computeVelocity(value, currentTotalSupply),
  //     firstBlockOfWeek: blockNumber,
  //     lastBlockOfWeek: blockNumber,
  //   });
  // }

  // --- COMMENTED OUT: CrossTokenDailySnapshot (not used by frontend, computable from DailySnapshot) ---
  // const crossDailyId = `${chainId}-${dayId}`;
  // const crossDaily = await context.CrossTokenDailySnapshot.get(crossDailyId);
  // if (crossDaily) {
  //   context.CrossTokenDailySnapshot.set({
  //     ...crossDaily,
  //     totalVolume: crossDaily.totalVolume + value,
  //     totalTransferCount: crossDaily.totalTransferCount + 1,
  //     totalMintVolume: crossDaily.totalMintVolume + mintVal,
  //     totalBurnVolume: crossDaily.totalBurnVolume + burnVal,
  //     netMintBurnFlow: crossDaily.netMintBurnFlow + netFlow,
  //   });
  // } else {
  //   context.CrossTokenDailySnapshot.set({
  //     id: crossDailyId,
  //     chainId,
  //     dayId,
  //     dayStartTimestamp: dayId * DAY,
  //     totalVolume: value,
  //     totalTransferCount: 1,
  //     totalMintVolume: mintVal,
  //     totalBurnVolume: burnVal,
  //     netMintBurnFlow: netFlow,
  //   });
  // }

  // 5. AccountDailyActivity for sender (skip for mints)
  if (!isMint) {
    const senderActivityId = `${chainId}-${token}-${from}-${dayId}`;
    const senderActivity = await context.AccountDailyActivity.get(senderActivityId);
    if (senderActivity) {
      context.AccountDailyActivity.set({
        ...senderActivity,
        transferCount: senderActivity.transferCount + 1,
        volumeOut: senderActivity.volumeOut + value,
      });
    } else {
      context.AccountDailyActivity.set({
        id: senderActivityId,
        chainId,
        token,
        account: from,
        dayId,
        transferCount: 1,
        volumeIn: 0n,
        volumeOut: value,
      });
    }
  }

  // 5b. AccountDailyActivity for receiver (skip for burns)
  if (!isBurn) {
    const receiverActivityId = `${chainId}-${token}-${to}-${dayId}`;
    const receiverActivity = await context.AccountDailyActivity.get(receiverActivityId);
    if (receiverActivity) {
      context.AccountDailyActivity.set({
        ...receiverActivity,
        transferCount: receiverActivity.transferCount + 1,
        volumeIn: receiverActivity.volumeIn + value,
      });
    } else {
      context.AccountDailyActivity.set({
        id: receiverActivityId,
        chainId,
        token,
        account: to,
        dayId,
        transferCount: 1,
        volumeIn: value,
        volumeOut: 0n,
      });
    }
  }
}
);
