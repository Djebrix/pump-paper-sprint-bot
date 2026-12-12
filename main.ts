// Sharpest Sprint — a risk-managed paper bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). Paper money only: it answers hello/batch lines with buy/sell
// orders and never touches a real wallet, key, or network.
//
// Shape of the strategy, from measuring the kit's dev window rather than from lore:
// the only reliably tradeable moment on a fresh curve is the first few slots, before
// the launch pump is fully priced; buying strength minutes later pays 1.25% curve
// fees each way plus 2 slots of latency to chase a move that has already happened.
// So the bot is a launch sniper with a rug filter, a small optional burst sleeve for
// older curves that are still accelerating, hard exits, and tiny guardrail probes.
//
//   hello -> caps/fees/capital; batch -> events, marks, fills, account.
//   Every reply stays inside caps.max_orders_per_batch; buys respect the
//   max_order_bps_of_real_reserve size cap via state.maxBuyLamports(mint).
//   Deterministic: no clock, no environment, no Math.random; iteration only over
//   insertion-ordered maps fed by the batch stream, so two runs of the same slot
//   sequence produce byte-identical orders.

import { pathToFileURL } from 'node:url';
import { runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // --- launch snipe (age measured in slots since the CreateEvent) ---
  snipeMaxAge: number; // last slot offset at which a launch buy may fire
  snipeMinAge: number; // earliest offset (let the creator's own buy print first)
  maxCreatorBuySol: number; // creator bought more than this: bundled launch, skip
  maxEarlyBuyers: number; // distinct non-creator buyers allowed before we buy
  minEarlyBuyers: number; // demand at least this much outside interest
  maxLaunchRun: number; // price may be at most this far above the create price
  minLaunchRun: number; // and at least this far (somebody actually wants it)
  snipeStakeSol: number;
  snipeSlipBps: number; // tight: refuse to chase a fill that jumped in latency
  // --- burst sleeve (older or unknown-age curves) ---
  burstEnabled: boolean;
  burstWindow: number; // slots of tape examined
  burstMinAge: number; // known-age curves must be at least this old
  burstMinNetSol: number; // net inflow over the window
  burstMinBuyers: number;
  burstMinBuyShare: number; // buy SOL / (buy + sell SOL) over the window
  burstMinUp: number; // price rise over the window, lower bound
  burstMaxUp: number; // ...and upper bound (already ran: skip)
  burstNearHigh: number; // price must sit at least this share of the window high
  burstStakeSol: number;
  burstSlipBps: number;
  // --- traction sleeve: first touch of a real-reserve band, then pyramid ---
  tractionEnabled: boolean;
  tractionMinRq: number; // buy the first time real SOL reaches this band...
  tractionMaxRq: number; // ...but not if it is already past it (move priced in)
  tractionMaxRun: number; // price vs create price ceiling (known-age curves)
  tractionMinFlow: number; // net inflow over the last 20 slots must exceed this
  tractionStakeSol: number; // total invested cap per traction position
  addSol: number; // each pyramid add (0 disables adds)
  addCooldownSlots: number;
  addIfUp: number; // add only while close value >= cost * (1 + this)
  addMinFlow: number; // add only while 20-slot net flow exceeds this
  // --- shared entry filters ---
  minRealSol: number; // real SOL reserve bounds at entry (liquidity floor/ceiling)
  maxRealSol: number;
  maxMainPositions: number; // of caps.max_open_positions; the rest stays for probes
  maxExposureSol: number; // total cost basis open at once
  maxEntriesPerMint: number;
  cooldownSlots: number; // after an exit, before the same mint may be re-bought
  minBuySol: number; // smallest order worth its tx fee (and the 0.01 round-trip bar)
  // --- exits (whole position unless noted) ---
  takeProfit: number; // sell everything at cost * (1 + this); 0 disables
  partialAt: number; // sell partialFrac at cost * (1 + this); 0 disables
  partialFrac: number;
  stopLoss: number; // sell at cost * (1 - this)
  trailArm: number; // trailing stop arms once value reached cost * (1 + this)
  trailDrop: number; // then sells on this pullback from the peak value
  maxHoldSlots: number; // time exit...
  holdIfUp: number; // ...unless still up at least this much
  bigSellSol: number; // any single recorded sell this large: exit now
  creatorSellExit: boolean; // creator selling is the classic rug tell
  fadeWindow: number; // exit when net flow over this window < -fadeNetSol
  fadeNetSol: number;
  // --- guardrail probes: >= 20 coins with a >= 0.01 SOL round trip ---
  targetCoins: number;
  probeSol: number;
  probePaceSecs: number; // block-time horizon the coin pace is scaled against
  maxProbesOpen: number;
  // --- drawdown brake ---
  brakeEquitySol: number; // below this equity, stakes halve
  haltEquitySol: number; // below this, no new main entries (probes still run)
}

// Tuned on the kit dev window (24h) split into four 6h quarters, preferring flat
// regions over the single best cell: momentum/burst buying lost in every quarter,
// a tight launch snipe plus a traction entry (first touch of ~3 SOL real reserves
// before the price has run >22% from create) was roughly break-even, and guardrail
// probes are kept minimal because each round trip pays ~2.5% in curve fees.
export const DEFAULT_PARAMS: Params = {
  snipeMaxAge: 3,
  snipeMinAge: 0,
  maxCreatorBuySol: 3,
  maxEarlyBuyers: 5,
  minEarlyBuyers: 2,
  maxLaunchRun: 0.1,
  minLaunchRun: -1,
  snipeStakeSol: 0.05,
  snipeSlipBps: 200,
  burstEnabled: false,
  burstWindow: 40,
  burstMinAge: 60,
  burstMinNetSol: 0.8,
  burstMinBuyers: 5,
  burstMinBuyShare: 0.7,
  burstMinUp: 0.05,
  burstMaxUp: 0.8,
  burstNearHigh: 0.93,
  burstStakeSol: 0.04,
  burstSlipBps: 600,
  tractionEnabled: true,
  tractionMinRq: 3,
  tractionMaxRq: 10,
  tractionMaxRun: 0.22,
  tractionMinFlow: 0,
  tractionStakeSol: 0.1,
  addSol: 0,
  addCooldownSlots: 10,
  addIfUp: 0,
  addMinFlow: 0,
  minRealSol: 1,
  maxRealSol: 60,
  maxMainPositions: 4,
  maxExposureSol: 1.2,
  maxEntriesPerMint: 2,
  cooldownSlots: 300,
  minBuySol: 0.01,
  takeProfit: 0.25,
  partialAt: 0,
  partialFrac: 0.5,
  stopLoss: 0.1,
  trailArm: 0.15,
  trailDrop: 0.18,
  maxHoldSlots: 150,
  holdIfUp: 0.1,
  bigSellSol: 0.3,
  creatorSellExit: true,
  fadeWindow: 20,
  fadeNetSol: 1.5,
  targetCoins: 22,
  probeSol: 0.01,
  probePaceSecs: 14_400, // pace probes over the first 4h of the 6h window
  maxProbesOpen: 1,
  brakeEquitySol: 9.3,
  haltEquitySol: 8.6,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback; close-value estimates only

interface Print {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  createdSlot: number | null;
  creator: string | null;
  createPrice: number;
  prints: Print[];
  creatorBuySol: number;
  creatorSold: boolean;
  anySell: boolean;
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  peakValue: number;
  lastValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  partialDone: boolean;
  burst: boolean;
  stakeCap: number;
  lastAddSlot: number;
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>(); // probe mints bought or buying; sold on landing
  const roundTripped = new Set<Pubkey>(); // mints with a filled buy (round-trip bar)
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = Math.max(p.burstWindow, p.fadeWindow) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: null, creator: null, createPrice: 0, prints: [],
        creatorBuySol: 0, creatorSold: false, anySell: false,
        entries: 0, lastExitSlot: -1e12,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  // Net recorded SOL flow over the last w slots of a tape.
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.prints.length - 1; i >= 0; i--) {
      const pr = t.prints[i]!;
      if (pr.slot <= now - w) break;
      net += pr.buy ? pr.sol : -pr.sol;
    }
    return net;
  };

  // Launch filter: young curve, modest creator buy, nobody has sold, the crowd has
  // not already piled in, and the price has not run away from the create price.
  const snipeOk = (t: Tape, now: number, price: number): boolean => {
    if (t.createdSlot === null) return false;
    const age = now - t.createdSlot;
    if (age < p.snipeMinAge || age > p.snipeMaxAge) return false;
    if (t.anySell || t.creatorSold) return false;
    if (t.creatorBuySol > p.maxCreatorBuySol) return false;
    const buyers = new Set<string>();
    for (const pr of t.prints) if (pr.buy && pr.user !== t.creator) buyers.add(pr.user);
    if (buyers.size < p.minEarlyBuyers || buyers.size > p.maxEarlyBuyers) return false;
    if (t.createPrice > 0) {
      const run = price / t.createPrice - 1;
      if (run < p.minLaunchRun || run > p.maxLaunchRun) return false;
    }
    return true;
  };

  // Burst filter: accelerating, broad-based inflow on a curve that is not brand new,
  // price rising but not vertical, still near its window high.
  const burstOk = (t: Tape, now: number): boolean => {
    if (!p.burstEnabled) return false;
    if (t.createdSlot !== null && now - t.createdSlot < p.burstMinAge) return false;
    if (t.creatorSold) return false;
    const from = now - p.burstWindow;
    const mid = now - p.burstWindow / 2;
    let buySol = 0, sellSol = 0, netOld = 0, netNew = 0;
    let startPrice = -1, high = 0, last = 0;
    const buyers = new Set<string>();
    for (const pr of t.prints) {
      if (pr.slot <= from) { startPrice = pr.price; continue; }
      if (startPrice < 0) startPrice = pr.price;
      const signed = pr.buy ? pr.sol : -pr.sol;
      if (pr.slot <= mid) netOld += signed; else netNew += signed;
      if (pr.buy) { buySol += pr.sol; buyers.add(pr.user); } else sellSol += pr.sol;
      if (pr.price > high) high = pr.price;
      last = pr.price;
    }
    if (buyers.size < p.burstMinBuyers) return false;
    if (buySol - sellSol < p.burstMinNetSol) return false;
    if (buySol + sellSol <= 0 || buySol / (buySol + sellSol) < p.burstMinBuyShare) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.burstMinUp || up > p.burstMaxUp) return false;
    if (last < high * p.burstNearHigh) return false;
    if (netNew <= 0 || netNew < netOld) return false; // inflow must not be fading
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const traded = new Set<Pubkey>();
      const bigSellNow = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy' && !f.client_id.startsWith('_')) {
          roundTripped.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.createdSlot = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.prints.push({
            slot: e.slot, buy: e.is_buy, sol, user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy) {
            t.anySell = true;
            if (sol >= p.bigSellSol) bigSellNow.add(e.mint);
            if (t.creator !== null && e.user === t.creator) t.creatorSold = true;
          } else if (t.creator !== null && e.user === t.creator) {
            t.creatorBuySol += sol;
          }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        // Keep the launch prints while the curve is young (snipe filter reads them);
        // afterwards only the rolling window matters.
        const young = t.createdSlot !== null && now - t.createdSlot <= p.snipeMaxAge + 2;
        if (!young) {
          let cut = 0;
          while (cut < t.prints.length && t.prints[cut]!.slot <= now - keepSlots) cut++;
          if (cut > 0) t.prints.splice(0, cut);
        }
      }

      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const cur = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') cur.buy = true; else cur.sell = true;
        pendingByMint.set(po.order.mint, cur);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

      // Close value of a position at the latest known reserves, fees deducted.
      const closeValue = (mint: Pubkey, tokens: bigint): number => {
        const curve = state.curves.get(mint);
        if (curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tok = Number(tokens);
        return ((tok * vq) / (vt + tok) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
      };

      // --- exits first: freeing a slot matters more than opening the next trade ---
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExitSlot = now; else t.entries--;
          }
          continue;
        }
        h.filled = true;
        const value = closeValue(mint, pos.token_amount);
        h.lastValue = value;
        if (value > h.peakValue) h.peakValue = value;
        equity += Math.max(0, value);
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue; // replay closes it
        if (pendingByMint.get(mint)?.sell) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && p.takeProfit > 0 && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trailDrop)) exit = true;
        if (!exit && bigSellNow.has(mint)) exit = true;
        if (!exit && p.creatorSellExit && t.creatorSold) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.openedSlot > p.maxHoldSlots && value < cost * (1 + p.holdIfUp)) exit = true;
        if (exit) {
          h.exiting = true;
          if (orders.length < orderCap) {
            orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          }
          continue;
        }
        if (p.partialAt > 0 && !h.partialDone && value >= cost * (1 + p.partialAt) && orders.length < orderCap) {
          const part = (pos.token_amount * BigInt(Math.round(p.partialFrac * 1000))) / 1000n;
          if (part > 0n && part < pos.token_amount) {
            h.partialDone = true;
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
          }
        }
      }

      // --- probes: sell the whole probe as soon as its buy has landed ---
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // --- entries ---
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMainPositions - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      const stakeScale = equity < p.brakeEquitySol ? 0.5 : 1;
      // Pyramid adds into strength: the size cap grows with real reserves, so a
      // runner admits real size only after it has proven itself.
      if (p.addSol > 0 && equity >= p.haltEquitySol) {
        for (const mint of traded) {
          if (orders.length >= orderCap) break;
          const h = held.get(mint);
          if (h === undefined || !h.filled || h.exiting || pendingByMint.has(mint)) continue;
          if (now - h.lastAddSlot < p.addCooldownSlots) continue;
          if (h.invested >= h.stakeCap - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          const curve = state.curves.get(mint);
          if (pos === undefined || curve === undefined || curve.complete) continue;
          const cost = Number(pos.cost_lamports) / LAMPORTS;
          if (h.lastValue < cost * (1 + p.addIfUp)) continue;
          if (flow(tapes.get(mint)!, now, 20) <= p.addMinFlow) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const amount = Math.min(p.addSol * stakeScale, capSol, h.stakeCap - h.invested, p.maxExposureSol - exposure, free - txSol);
          if (amount < p.minBuySol) continue;
          orders.push({
            side: 'buy', mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.burstSlipBps,
          });
          h.invested += amount;
          h.lastAddSlot = now;
          free -= amount + txSol;
          exposure += amount;
        }
      }
      if (equity >= p.haltEquitySol) {
        // Rank this slot's traded mints: launches first (their window closes in
        // slots), then bursts by net inflow. Deterministic tie-break by mint.
        const candidates: { mint: Pubkey; burst: boolean; traction: boolean; score: number }[] = [];
        for (const mint of traded) {
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
          const t = tapes.get(mint)!;
          if (t.entries >= p.maxEntriesPerMint || now - t.lastExitSlot < p.cooldownSlots) continue;
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          if (snipeOk(t, now, price)) candidates.push({ mint, burst: false, traction: false, score: 1e6 + flow(t, now, 10) });
          else if (
            p.tractionEnabled && t.entries === 0 && !t.creatorSold &&
            realSol >= p.tractionMinRq && realSol <= p.tractionMaxRq &&
            flow(t, now, 20) > p.tractionMinFlow &&
            (t.createPrice <= 0 || price / t.createPrice - 1 <= p.tractionMaxRun)
          ) candidates.push({ mint, burst: false, traction: true, score: 5e5 + realSol });
          else if (burstOk(t, now)) candidates.push({ mint, burst: true, traction: false, score: flow(t, now, p.burstWindow) });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates) {
          if (orders.length >= orderCap || slotsLeft <= 0 || mainLeft <= 0) break;
          const want = (c.traction ? p.tractionStakeSol : c.burst ? p.burstStakeSol : p.snipeStakeSol) * stakeScale;
          const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
          const amount = Math.min(want, capSol, p.maxExposureSol - exposure, free - txSol);
          if (amount < p.minBuySol) continue;
          orders.push({
            side: 'buy', mint: c.mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: c.burst ? p.burstSlipBps : p.snipeSlipBps,
          });
          held.set(c.mint, {
            openedSlot: now, peakValue: 0, lastValue: 0, invested: amount,
            exiting: false, filled: false, partialDone: false, burst: c.burst,
            stakeCap: c.traction ? p.tractionStakeSol : amount, lastAddSlot: now,
          });
          tapes.get(c.mint)!.entries++;
          free -= amount + txSol;
          exposure += amount;
          slotsLeft--;
          mainLeft--;
        }
      }

      // --- guardrail pacing: distinct-coin round trips must reach the bar ---
      if (
        probes.size < p.maxProbesOpen && slotsLeft > 0 && orders.length < orderCap &&
        firstBlockTime !== null && lastBlockTime !== null && roundTripped.size < p.targetCoins
      ) {
        const elapsed = lastBlockTime - firstBlockTime;
        const pace = Math.min(1, elapsed / p.probePaceSecs);
        if (roundTripped.size < Math.ceil(p.targetCoins * pace)) {
          // Most liquid recently-traded curve we have not round-tripped yet,
          // preferring positive recent flow so the probe is not bought into a dump.
          let best: Pubkey | null = null;
          let bestScore = -Infinity;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
            if (roundTripped.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (realSol < p.probeSol * 150) continue; // size cap must admit the probe
            const score = flow(tapes.get(mint)!, now, 20) + Math.min(realSol, 50) / 100;
            if (score > bestScore) { bestScore = score; best = mint; }
          }
          if (best !== null && free >= p.probeSol + 2 * txSol) {
            orders.push({
              side: 'buy', mint: best,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: 1000,
            });
            probes.add(best);
          }
        }
      }
      return orders;
    },
  };
}

const invokedAsMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsMain) {
  await runBot(createBot(DEFAULT_PARAMS));
}
