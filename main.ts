// Pullback, Not Chase — clean Pump.fun 6H paper benchmark bot.
// Bounty: u-luna-dev-clean-pump-fun-6h-paper-trading-02211280
//
// The opposite of a sniper. This bot never buys a young coin and
// never chases a green candle: a curve must first prove itself
// with real reserve and a long trade history, then pull back at
// least 30% from its peak while buy flow still holds up, which
// reads as profit-taking into genuine demand rather than a rug
// in progress. Stake is a modest 0.05 SOL, one entry per coin.
//
// Exits match the temperament: +30% take-profit, -20% stop, a
// trailing cut once a +20% peak fades 15%, or an ~80-minute
// time stop. Most of the time it simply holds cash, which on
// this tape is a feature, not a bug.
//
// Deterministic throughout: no clock, no randomness, feed only.
import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const STAKE = LAMPORTS_PER_SOL / 20n;           // 0.05 SOL per entry
const MIN_BUY = (LAMPORTS_PER_SOL * 2n) / 100n; // 0.02 SOL floor
const BUY_SLIPPAGE_BPS = 1_500;
const SELL_SLIPPAGE_BPS = 4_000;

type Coin = {
  peakPrice: number; lastPrice: number; trades: number;
  buySol: number; sellSol: number; lastSlot: number;
};

const coins = new Map<string, Coin>();
const enteredAt = new Map<string, number>();
const peakRatio = new Map<string, number>();
const exiting = new Set<string>();
const traded = new Set<string>();

await runBot({
  onBatch(state, batch) {
    // Track each curve's peak price and lifetime buy/sell flow.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = { peakPrice: 0, lastPrice: 0, trades: 0, buySol: 0, sellSol: 0, lastSlot: e.slot };
        coins.set(e.mint, coin);
      }
      const token = Number(e.virtual_token_reserves);
      const price = token > 0 ? Number(e.virtual_quote_reserves) / token : 0;
      if (price > 0) {
        coin.lastPrice = price;
        if (price > coin.peakPrice) coin.peakPrice = price;
      }
      coin.trades += 1;
      coin.lastSlot = e.slot;
      const sol = Number(e.quote_amount) / 1e9;
      if (e.is_buy) coin.buySol += sol; else coin.sellSol += sol;
    }
    // Forget long-quiet coins we do not hold.
    if (batch.seq % 500 === 0) {
      for (const [mint, coin] of coins) {
        if (batch.slot - coin.lastSlot > 18_000 && !state.positions.has(mint)) {
          coins.delete(mint);
        }
      }
    }

    const orders: OrderInput[] = [];
    const capOrders = state.hello.caps.max_orders_per_batch;

    // Exits: modest target, tight stop, patient clock.
    for (const [mint, holding] of state.positions) {
      if (exiting.has(mint) || orders.length >= capOrders) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || holding.token_amount === 0n) continue;
      const spot = Number(holding.token_amount) *
        (Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves));
      const ratio = holding.cost_lamports > 0n
        ? spot / Number(holding.cost_lamports) : 1;
      const peak = Math.max(peakRatio.get(mint) ?? ratio, ratio);
      peakRatio.set(mint, peak);
      const heldSlots = batch.slot - (enteredAt.get(mint) ?? batch.slot);
      const shouldExit =
        ratio >= 1.3 ||                        // +30% take-profit
        ratio <= 0.8 ||                        // -20% stop
        (peak >= 1.2 && ratio <= peak * 0.85) || // trailing fade
        heldSlots > 12_000;                    // ~80 minutes held
      if (shouldExit) {
        orders.push({
          side: 'sell', mint, token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        exiting.add(mint);
      }
    }
    for (const mint of [...exiting]) {
      if (!state.positions.has(mint)) { exiting.delete(mint); peakRatio.delete(mint); }
    }

    // Entries: proven curve, orderly pullback, demand intact.
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    if (slots > 0 && orders.length < capOrders) {
      const candidates: { mint: string; score: number }[] = [];
      for (const [mint, coin] of coins) {
        if (traded.has(mint) || state.positions.has(mint)) continue;
        if (coin.trades < 50 || coin.peakPrice === 0 || coin.lastPrice === 0) continue;
        if (batch.slot - coin.lastSlot > 600) continue; // must still be trading
        const fromPeak = coin.lastPrice / coin.peakPrice;
        if (fromPeak > 0.7 || fromPeak < 0.4) continue; // 30-60% pullback
        const flow = coin.buySol + coin.sellSol;
        const buyShare = flow > 0 ? coin.buySol / flow : 0;
        if (buyShare < 0.57) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / 1e9;
        if (reserveSol < 15) continue;
        if (state.maxBuyLamports(mint) < MIN_BUY) continue;
        // Rank by pullback depth on the fattest curves first.
        candidates.push({ mint, score: (1 - fromPeak) * Math.min(reserveSol, 60) });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const { mint } of candidates) {
        if (slots <= 0 || orders.length >= capOrders) break;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < STAKE ? cap : STAKE;
        if (amount < MIN_BUY || free < amount + tx) continue;
        orders.push({
          side: 'buy', mint, quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        traded.add(mint);
        enteredAt.set(mint, batch.slot);
        free -= amount + tx;
        slots -= 1;
      }
    }
    return orders;
  },
});
