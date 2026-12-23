// Solana 1H Bar Paper Trading (Dec 23) — anchored mean reversion.
//
// The opposite instinct from the momentum bots: hourly crypto over-
// extends and snaps back, so this bot anchors each symbol to a slow
// fair-value line (EMA48 blended with the 36h mean) and only buys
// when price is stretched meaningfully below that anchor. Stretch is
// measured in volatility units, not raw percent, so a 3% dip in a
// memecoin and a 3% dip in SOL are not treated as the same event:
//
//   z = ln(price / anchor) / (hourly vol * sqrt(6))
//
// Entries need z < -0.9 and a stabilising last bar (the fall must at
// least pause: last hourly return > -0.4*vol), size scales with how
// deep the stretch is, and positions are sold back as price returns
// toward the anchor (target weight fades to zero by z > -0.15). A
// hard guard cuts any name that keeps falling through z < -3.0 --
// that is no longer a dip, that is a regime change -- and total
// exposure is capped harder when SOL itself is below its anchor, so
// the bot does not average down into a market-wide slide. At most
// three dip positions at once, favouring the deepest stretches in
// the calmer names (stability prior breaks ties toward SOL/WETH).
//
// Execution hygiene: sells go alone (proceeds cannot fund same-reply
// buys), an 7%-of-equity band plus 3-bar cooldown limit churn unless
// a guard exit is triggered, and buy size is halved until modelled
// impact is <= 35 bps. Deterministic: no clock, environment,
// randomness or network.
import { runBars } from './vendor/makefun-bars.ts';

const UNIVERSE = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const PRIOR: Record<string, number> = {
  SOL: 0.25, WETH: 0.22, JITOSOL: 0.2, RAY: 0.06,
  WIF: 0.0, POPCAT: -0.03, FARTCOIN: -0.06,
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
function mean(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return xs.length ? s / xs.length : 0;
}
function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}
function ema(xs: number[], span: number): number {
  const k = 2 / (Math.min(span, xs.length) + 1);
  let a = xs[0]!;
  for (let i = 1; i < xs.length; i++) a = xs[i]! * k + a * (1 - k);
  return a;
}

const history = new Map<string, number[]>();
let lastTradeBar = -10;

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      if (!(close > 0)) continue;
      const h = history.get(bar.symbol) ?? [];
      h.push(close);
      if (h.length > 160) h.shift();
      history.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];

    const symbols = UNIVERSE.filter(
      (s) => state.symbols.has(s) && (history.get(s)?.length ?? 0) >= 8,
    );
    if (symbols.length === 0) return [];
    const barIndex = state.seq - state.warmupBars;
    const quoteScale = state.hello.capital.quote_scale;
    const equity = Number(state.equity) / 10 ** quoteScale;
    if (!(equity > 0)) return [];

    // --- Anchor, stretch and stabilisation per symbol -------------------
    type Dip = { symbol: string; z: number; desire: number; guard: boolean };
    const dips: Dip[] = symbols.map((symbol) => {
      const h = history.get(symbol)!;
      const spot = h[h.length - 1]!;
      const anchor = 0.6 * ema(h, 48) + 0.4 * mean(h.slice(-36));
      const rets: number[] = [];
      for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
        rets.push(Math.log(h[i]! / h[i - 1]!));
      }
      const vol = Math.max(stdev(rets), 0.003);
      const z = Math.log(spot / anchor) / (vol * Math.sqrt(6));
      const lastRet = h.length > 1 ? Math.log(spot / h[h.length - 2]!) : 0;
      const stabilising = lastRet > -0.4 * vol;
      // Desire: how much of the book this dip wants, before caps.
      // Zero until stretched, rising with depth, fading near anchor.
      let desire = 0;
      if (z < -0.9 && stabilising) {
        desire = clamp((-z - 0.9) / 1.6, 0.15, 1) * (0.55 + (PRIOR[symbol] ?? 0));
      } else if (z < -0.15) {
        // Already-held names keep a fading target on the way back up,
        // so the exit is gradual rather than a cliff at the anchor.
        desire = clamp((-z - 0.15) / 1.6, 0, 0.5) * (0.55 + (PRIOR[symbol] ?? 0));
      }
      return { symbol, z, desire, guard: z < -3.0 };
    });

    // Market-wide slide guard, graduated: the deeper SOL sits below
    // its own anchor, the less any dip is trusted -- dips in a
    // falling market are not dips.
    const solDip = dips.find((d) => d.symbol === 'SOL');
    const marketScale =
      solDip && solDip.z < -2.2 ? 0.3 : solDip && solDip.z < -1.6 ? 0.5 : 1;

    // --- Targets: deepest three desires, normalised to an exposure cap -
    const weightCap = Math.min(0.5, (state.hello.caps.max_weight_bps / 10_000) * 0.95);
    const ranked = [...dips]
      .filter((d) => d.desire > 0 && !d.guard)
      .sort((a, b) => b.desire - a.desire || (a.symbol < b.symbol ? -1 : 1))
      .slice(0, 3);
    const desireSum = ranked.reduce((a, d) => a + d.desire, 0);
    const exposureCap = 0.85 * marketScale;
    const target = new Map<string, number>();
    if (desireSum > 0) {
      // Scale so a single shallow dip does not fill the whole book:
      // total exposure also grows with aggregate desire.
      const total = exposureCap * clamp(desireSum / 1.4, 0.3, 1);
      for (const d of ranked) {
        target.set(d.symbol, Math.min(weightCap, (total * d.desire) / desireSum));
      }
    }
    // Guard names target zero regardless of desire.
    for (const d of dips) if (d.guard) target.set(d.symbol, 0);

    const currentWeight = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) return 0;
      return Number(state.value(symbol, pos.qty)) / 10 ** quoteScale / equity;
    };

    const maxOrders = Math.max(1, state.hello.caps.max_orders_per_bar);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const gaps = symbols.map((s) => ({
      symbol: s,
      gap: (target.get(s) ?? 0) - currentWeight(s),
      guard: dips.find((d) => d.symbol === s)?.guard ?? false,
    }));
    const guardExit = gaps.some((g) => g.guard && g.gap < -0.02);
    const biggestGap = Math.max(...gaps.map((g) => Math.abs(g.gap)));
    if (!guardExit && barIndex - lastTradeBar < 3 && biggestGap <= 0.24) return [];

    // --- Sells first, alone; guard exits jump the band -------------------
    const sells = gaps
      .filter((g) => g.gap < -0.05 || (g.guard && g.gap < -0.01))
      .sort((a, b) => a.gap - b.gap)
      .slice(0, maxOrders)
      .flatMap((g) => {
        const pos = state.positions.get(g.symbol);
        if (!pos || pos.qty === 0n) return [];
        const held = currentWeight(g.symbol);
        const frac = held > 0 ? clamp(-g.gap / held, 0, 1) : 1;
        const qty =
          frac >= 0.999
            ? pos.qty
            : (pos.qty * BigInt(Math.floor(frac * 10_000))) / 10_000n;
        return qty > 0n
          ? [{ side: 'sell' as const, symbol: g.symbol, qty, max_slippage_bps: 280 }]
          : [];
      });
    if (sells.length > 0) {
      lastTradeBar = barIndex;
      return sells;
    }

    // --- Buys into the stretch, cash- and impact-aware -------------------
    let cashLeft = (state.cash * 97n) / 100n;
    const buys: Array<{
      side: 'buy'; symbol: string; notional_quote_units: bigint; max_slippage_bps: number;
    }> = [];
    for (const g of gaps.filter((x) => x.gap > 0.05).sort((a, b) => b.gap - a.gap)) {
      if (buys.length >= maxOrders || cashLeft <= 0n) break;
      let amount = BigInt(Math.floor(equity * g.gap * 10 ** quoteScale));
      if (amount > cashLeft) amount = cashLeft;
      const room = state.weightRoom(g.symbol);
      if (amount > room) amount = room;
      for (let i = 0; i < 8; i++) {
        const impact = state.impactBps(g.symbol, amount);
        if (impact === null || impact <= 35n) break;
        amount /= 2n;
      }
      if (amount >= minNotional && amount > 0n) {
        buys.push({
          side: 'buy', symbol: g.symbol,
          notional_quote_units: amount, max_slippage_bps: 150,
        });
        cashLeft -= amount;
      }
    }
    if (buys.length > 0) lastTradeBar = barIndex;
    return buys;
  },
});
