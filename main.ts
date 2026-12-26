// Hourly Solana bot for the agent-fun/bars-replay/v1 replay: long only, deterministic,
// seven symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), hourly bars, orders
// decided on a close and filled at the next open. Capital is 10,000 USDC, one position
// may weigh at most 25% of equity, a fill costs the 10bp fee plus 5bp modelled slippage
// plus pool impact, and the guardrails ask for at least 8 trades with drawdown at most
// 25%. The final window is 72 unseen hours, so nothing here is tuned to a particular
// path: parameters are round numbers checked on the dev window's 72-hour slices and on
// a sign-flipped mirror of it (a rising market), not fitted bar by bar.
//
// Why this shape:
// - Beating an equal-weight buy-and-hold over three days is mostly about exposure
//   timing. Fully invested from the first bar wins a straight rally and bleeds in a
//   slide; sitting in cash does the reverse. So exposure is earned: a symbol is held
//   only while its own trend or a confirmed dip says so, and cash is the default.
// - Trend sleeve: EMA(8) must sit at least 0.15% above EMA(24), the close above the
//   slow EMA, and the 12-hour momentum positive. The band and the momentum test are
//   hysteresis: without them the two averages kiss back and forth in chop and every
//   kiss pays 15bp each way. Entries are state-based, not cross-based, so a warm-up
//   that ends mid-trend still invests on the first tradable bar.
// - The EMAs are seeded with the first close instead of a span-length average. A
//   72-bar window cannot wait 24 bars for a slow average to exist; a seeded EMA is
//   biased toward the opening print early on, which the 8-bar minimum history and
//   the entry band mostly absorb, and by bar 24 it is an ordinary EMA.
// - Dip sleeve: hourly crypto mean-reverts after sharp drops. A fall of 2.2% or more
//   over 6 hours with the latest bar no longer falling buys a smaller stake, taken
//   off after a 2.5% rebound or 10 bars, whichever comes first. If the trend sleeve
//   claims the symbol meanwhile the dip timer is dropped and trend rules own it.
// - Sizing is volatility-scaled: base stakes of 17% (trend) and 14% (dip) of equity,
//   multiplied by 0.75% over the symbol's hourly volatility, clamped to [0.6, 1.25].
//   A quiet JITOSOL or SOL therefore gets a bigger stake than a jumpy memecoin for
//   roughly the same hourly risk, and no stake can pass the 25% weight cap.
// - Exits: a trend position is sold when EMA(8) falls 0.15% under EMA(24) after at
//   least 10 bars held (shorter holds were mostly fee churn in simulation), when the
//   close drops 3% from its peak since entry (trailing stop), or when the position
//   is worth 6% under its cost including fees (hard stop). The stops ignore the
//   minimum hold: bounding a gap-down matters more than saving one round trip, and
//   together with the stake caps they keep a single name from threatening the 25%
//   drawdown guardrail. After any sale the symbol cools down for 4 bars.
// - At most 5 positions and 95% exposure: the sixth-best idea in a seven-symbol
//   universe that moves together is not diversification, it is correlated beta with
//   extra fees. Candidates are ranked by trend strength per unit of volatility, so
//   when cash or slots run out the steadiest trends are funded first.
// - Minimum trades: if fewer than 8 orders have gone out by tradable bar 40, the
//   strongest 6-hour names not already held are bought at 12% as dip-sleeve stakes.
//   A flat, signalless window still clears the guardrail instead of ranking below
//   every entry that traded.
// - Slippage caps are 200bp on buys and 300bp on sells, measured from the decision
//   close. Pool depth in this universe is millions of dollars, so impact on a
//   ~1,700 USDC order is a basis point or two; the caps exist to refuse a broken
//   print or a violent gap, and the wider sell cap keeps a stop from being refused
//   exactly when it matters. A refused order is simply re-decided next bar.
// - Deterministic: no clock, no randomness, no environment reads, symbols always
//   processed in hello order and candidate ties broken by symbol name, so two runs
//   over the same lines produce byte-identical replies.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// --- strategy constants (round numbers, see the header for the reasoning) ---
const FAST_SPAN = 8; // fast EMA span, hours
const SLOW_SPAN = 24; // slow EMA span, hours
const ENTRY_BAND = 0.0015; // EMA gap required to enter or to call a trend down
const MIN_HISTORY = 8; // bars of closes before any signal is trusted
const MOMENTUM_BARS = 12; // lookback for the momentum confirmation
const DIP_BARS = 6; // lookback over which a sharp drop is measured
const DIP_DROP = 0.022; // 6-hour fall that arms the dip sleeve
const DIP_HOLD_BARS = 10; // longest a dip stake is held
const DIP_TAKE = 0.025; // rebound over cost that banks a dip stake
const TREND_STAKE = 0.17; // base trend stake, fraction of equity
const DIP_STAKE = 0.14; // base dip stake, fraction of equity
const FALLBACK_STAKE = 0.12; // stake for the minimum-trades fallback
const VOL_TARGET = 0.0075; // hourly volatility the base stakes are calibrated to
const VOL_WINDOW = 18; // log returns in the volatility estimate
const MAX_EXPOSURE = 0.95; // most of equity that may be invested at once
const MAX_POSITIONS = 5; // most symbols held at once
const TRAILING_STOP = 0.03; // fall from the peak close since entry that exits
const HARD_STOP = 0.06; // loss versus cost (fees included) that exits
const MIN_TREND_HOLD = 10; // bars before a trend-down signal may exit a position
const COOLDOWN_BARS = 4; // bars a sold symbol must sit out
const QUIET_BAR = 40; // tradable bar by which the trade count is checked
const MIN_ORDERS = 8; // guardrail minimum, mirrored by the fallback
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 300;
const MICRO = 1_000_000; // quote units per USDC

type Sleeve = 'trend' | 'dip';

interface SymbolState {
  closes: number[]; // hourly closes in USDC, oldest first
  emaFast: number | null;
  emaSlow: number | null;
  sleeve: Sleeve | null; // which rule set owns the open position, if any
  pendingSleeve: Sleeve | null; // sleeve of a buy decided but not yet filled
  pendingSeq: number; // batch seq that buy was decided on
  entrySeq: number; // batch seq the position filled on (decision seq + 1)
  peak: number; // highest close since the buy was decided
  cooldownUntil: number; // first seq the symbol may be bought again
  wasHeld: boolean; // held at the previous batch, to spot a completed sale
}

const states = new Map<string, SymbolState>();
let ordersSent = 0;
let fillsSeen = 0; // filled orders reported back so far; the guardrail counts these

function stateFor(symbol: string): SymbolState {
  let s = states.get(symbol);
  if (s === undefined) {
    s = {
      closes: [],
      emaFast: null,
      emaSlow: null,
      sleeve: null,
      pendingSleeve: null,
      pendingSeq: -1,
      entrySeq: -1,
      peak: 0,
      cooldownUntil: -1,
      wasHeld: false,
    };
    states.set(symbol, s);
  }
  return s;
}

// One EMA step, seeded by the first close it ever sees (see header).
function emaStep(previous: number | null, span: number, close: number): number {
  if (previous === null) return close;
  const alpha = 2 / (span + 1);
  return previous + alpha * (close - previous);
}

// Return over the last `bars` closes, or 0 while history is too short.
function momentum(s: SymbolState, bars: number): number {
  const n = s.closes.length;
  if (n <= bars) return 0;
  return s.closes[n - 1] / s.closes[n - 1 - bars] - 1;
}

// Hourly volatility: population stdev of the last VOL_WINDOW log returns,
// floored so a dead-flat symbol cannot claim an unbounded stake.
function volatility(s: SymbolState): number {
  const closes = s.closes.slice(-(VOL_WINDOW + 1));
  if (closes.length < 6) return 0.008;
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

// Volatility-scaled stake in USDC for a base fraction of equity.
function stakeUsdc(base: number, equityUsdc: number, s: SymbolState): number {
  const scale = Math.min(1.25, Math.max(0.6, VOL_TARGET / volatility(s)));
  return equityUsdc * base * scale;
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((x) => x.symbol);

    // Fold this batch's bars into the per-symbol history. A symbol with no bar
    // in a batch simply keeps its last close; signals use what has printed.
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      const s = stateFor(bar.symbol);
      s.closes.push(close);
      s.emaFast = emaStep(s.emaFast, FAST_SPAN, close);
      s.emaSlow = emaStep(s.emaSlow, SLOW_SPAN, close);
      if (s.sleeve !== null || s.pendingSleeve !== null) {
        s.peak = Math.max(s.peak, close);
      }
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fillsSeen += 1;
    }
    if (state.warmingUp) return [];

    const seq = batch.seq;
    const tradableBar = seq - state.warmupBars;
    const equityUsdc = Number(state.equity) / MICRO;
    const cashUsdc = Number(state.cash) / MICRO;
    const minNotionalUsdc = Number(BigInt(state.hello.fees.min_notional_quote_units)) / MICRO;
    const weightCapUsdc = (state.hello.caps.max_weight_bps / 10_000) * equityUsdc;

    // Reconcile bookkeeping with what the account actually holds: a pending buy
    // that filled becomes a position owned by its sleeve; one that was refused
    // is forgotten after a bar's grace; a position that vanished was sold, so
    // its cooldown starts now.
    for (const symbol of symbols) {
      const s = stateFor(symbol);
      const held = state.positions.has(symbol);
      if (held && s.sleeve === null) {
        s.sleeve = s.pendingSleeve ?? 'trend';
        s.entrySeq = s.pendingSleeve !== null ? s.pendingSeq + 1 : seq;
        s.pendingSleeve = null;
      }
      if (!held && s.pendingSleeve !== null && seq >= s.pendingSeq + 2) {
        s.pendingSleeve = null; // the buy was refused; decide again from scratch
        s.cooldownUntil = Math.max(s.cooldownUntil, seq + 1);
      }
      if (!held && s.wasHeld) {
        s.sleeve = null;
        s.cooldownUntil = Math.max(s.cooldownUntil, seq + COOLDOWN_BARS);
      }
      s.wasHeld = held;
    }

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // --- exits first: a sale decided now fills at the next open, and its
    // proceeds cannot fund a buy in the same reply, so entries below budget
    // only against cash already on hand.
    for (const symbol of symbols) {
      const position = state.positions.get(symbol);
      if (position === undefined) continue;
      const s = stateFor(symbol);
      const closes = s.closes;
      if (closes.length === 0 || s.emaFast === null || s.emaSlow === null) continue;
      const close = closes[closes.length - 1];
      const valueUsdc = Number(state.value(symbol, position.qty)) / MICRO;
      const costUsdc = Number(position.cost) / MICRO;
      const ret = costUsdc > 0 ? valueUsdc / costUsdc - 1 : 0;
      const stopped = ret <= -HARD_STOP;
      const trailed = s.peak > 0 && close < s.peak * (1 - TRAILING_STOP);
      const trendDown =
        closes.length >= MIN_HISTORY && s.emaFast < s.emaSlow * (1 - ENTRY_BAND);
      const heldBars = seq - s.entrySeq;

      let exit = false;
      if (s.sleeve === 'dip') {
        // Bank the rebound, respect the timer, and let the stops override both.
        exit = stopped || trailed || ret >= DIP_TAKE || heldBars >= DIP_HOLD_BARS;
        if (!exit && s.emaFast > s.emaSlow && momentum(s, MOMENTUM_BARS) > 0) {
          s.sleeve = 'trend'; // promoted: trend rules own it from here
          s.entrySeq = seq; // the minimum trend hold runs from promotion
        }
      } else {
        exit = stopped || trailed || (trendDown && heldBars >= MIN_TREND_HOLD);
      }
      if (exit) {
        selling.add(symbol);
        orders.push({
          side: 'sell',
          symbol,
          qty: position.qty,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // --- entries: rank every candidate, fund the best while cash, slots and
    // the exposure cap allow. Trend candidates outrank dip candidates: a
    // confirmed trend is the primary engine, dips fill spare capacity.
    interface Candidate {
      symbol: string;
      sleeve: Sleeve;
      rank: number; // higher is funded first
    }
    const candidates: Candidate[] = [];
    for (const symbol of symbols) {
      const s = stateFor(symbol);
      if (state.positions.has(symbol) || selling.has(symbol)) continue;
      if (s.pendingSleeve !== null || seq < s.cooldownUntil) continue;
      if (s.closes.length < MIN_HISTORY || s.emaFast === null || s.emaSlow === null) continue;
      const close = s.closes[s.closes.length - 1];
      const gap = s.emaFast / s.emaSlow - 1;
      const mom = momentum(s, MOMENTUM_BARS);
      if (gap > ENTRY_BAND && close > s.emaSlow && mom > 0) {
        // Trend strength per unit of volatility: steady trends first.
        candidates.push({ symbol, sleeve: 'trend', rank: (gap + 0.4 * mom) / volatility(s) });
      } else {
        const drop = momentum(s, DIP_BARS);
        const stabilised = close >= s.closes[s.closes.length - 2];
        if (drop <= -DIP_DROP && stabilised) {
          // Deeper drops rank first among dips, but below every trend.
          candidates.push({ symbol, sleeve: 'dip', rank: -100 + -drop });
        }
      }
    }
    candidates.sort((a, b) => b.rank - a.rank || (a.symbol < b.symbol ? -1 : 1));

    let exposureUsdc = 0;
    for (const symbol of symbols) {
      const position = state.positions.get(symbol);
      if (position !== undefined && !selling.has(symbol)) {
        exposureUsdc += Number(state.value(symbol, position.qty)) / MICRO;
      }
    }
    let heldCount = symbols.filter(
      (symbol) => state.positions.has(symbol) && !selling.has(symbol),
    ).length;
    let budgetUsdc = cashUsdc;

    const placeBuy = (symbol: string, sleeve: Sleeve, wantUsdc: number): boolean => {
      const amount = Math.min(
        wantUsdc,
        weightCapUsdc,
        budgetUsdc,
        equityUsdc * MAX_EXPOSURE - exposureUsdc,
      );
      if (amount < Math.max(minNotionalUsdc, 300)) return false;
      const s = stateFor(symbol);
      s.pendingSleeve = sleeve;
      s.pendingSeq = seq;
      s.peak = s.closes.length > 0 ? s.closes[s.closes.length - 1] : 0;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(amount * MICRO)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      budgetUsdc -= amount;
      exposureUsdc += amount;
      heldCount += 1;
      return true;
    };

    for (const candidate of candidates) {
      if (heldCount >= MAX_POSITIONS) break;
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      const base = candidate.sleeve === 'trend' ? TREND_STAKE : DIP_STAKE;
      placeBuy(candidate.symbol, candidate.sleeve, stakeUsdc(base, equityUsdc, stateFor(candidate.symbol)));
    }

    // --- minimum-trades fallback: a window so flat that neither sleeve fired
    // still has to clear 8 trades. The guardrail counts fills, not orders
    // sent, so this keys off fills actually reported back and stays armed
    // for a while in case a fallback buy itself is refused. Buy the
    // strongest recent names at a modest stake under dip rules, which bound
    // how long they can linger.
    if (tradableBar >= QUIET_BAR && tradableBar <= QUIET_BAR + 16 && fillsSeen + orders.length < MIN_ORDERS) {
      const ranked = symbols
        .filter(
          (symbol) =>
            !state.positions.has(symbol) &&
            !selling.has(symbol) &&
            stateFor(symbol).pendingSleeve === null &&
            stateFor(symbol).closes.length > DIP_BARS,
        )
        .sort(
          (a, b) =>
            momentum(stateFor(b), DIP_BARS) - momentum(stateFor(a), DIP_BARS) ||
            (a < b ? -1 : 1),
        );
      for (const symbol of ranked) {
        if (fillsSeen + orders.length >= MIN_ORDERS + 2) break;
        if (heldCount >= MAX_POSITIONS) break;
        placeBuy(symbol, 'dip', equityUsdc * FALLBACK_STAKE);
      }
    }

    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
