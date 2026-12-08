// Ledger Trend Bot — BTC Ledger (agent-fun/btc-ledger/v1).
//
// Idea, in one paragraph: the practice window shows 15-minute momentum
// churns itself to death (the kit's momentum baseline trades 440 times and
// keeps 0.62 BTC), while the three assets mostly move together and trend
// for hours. So this bot trades rarely and only with a confirmed trend:
// it enters when a short average crosses above a long one, sizes a fixed
// third of total holdings, and then lets the position run, exiting only on
// a stop-loss, a trailing stop, or a portfolio-level drawdown guard. No
// exit on the averages crossing back down — at 15-minute scale that signal
// whipsaws and the round-trip fee eats the edge. See STRATEGY.md.
//
// The protocol (one JSON object per line each way, nothing else):
//   In:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//        Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//        N a whole number 20..100. Anything else counts as a hold.
// A decision fills at the open of the asset's next candle; an order on an
// asset with no candle at the next step is rejected. The bot therefore
// tracks its own fills: a pending order is applied when the asset's next
// line closes exactly one step later, and dropped otherwise. Every amount
// is a BigInt; no float touches a price. No randomness, no clock: the same
// lines always give the same answers.

const STEP_MS = 15 * 60_000;
const PBTC = 1_000_000_000_000n;
const START_PBTC = PBTC;

// Strategy parameters — few, coarse, chosen for robustness across the
// practice window, its mirror image, and shuffled-return windows (see
// STRATEGY.md), not tuned to one path.
const FAST_LEN = 6; // short average, in candles
const SLOW_LEN = 24; // long average, in candles
const BUY_PCT = 33; // percent of total holdings per entry
const MAX_POSITIONS = 2; // held + pending buys, at most
const STOP_BP = 200; // stop-loss: 2% below the fill price
const TRAIL_BP = 400; // trailing stop: 4% below the peak close since entry
const GUARD_PPM = 20_000; // portfolio guard: 2% drawdown from the equity peak
const GUARD_PAUSE_STEPS = 12; // steps with no new entries after the guard fires

const HOLD = '{"action":"hold"}';
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  /** A buy's spend in pBTC, or a sell's quantity in 10^-12 units. */
  amount: bigint;
}

interface AssetState {
  closes: bigint[];
  held: boolean;
  qty: bigint;
  entry: bigint; // fill price (open) of the current position, 0 when flat
  peak: bigint; // highest close since entry, 0 when flat
  pending: Pending | null;
}

const states = new Map<Asset, AssetState>();
for (const a of ASSETS) {
  states.set(a, { closes: [], held: false, qty: 0n, entry: 0n, peak: 0n, pending: null });
}

let balance = START_PBTC; // BTC balance in pBTC, as the bot tracks it
const latestClose = new Map<Asset, bigint>();
let equityPeak = START_PBTC;
let pausedUntilStep = -1;
let step = 0;
let lastT: number | null = null;

const afterFee = (x: bigint): bigint => (x * 9_970n) / 10_000n;
const valueOf = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;

/** Total holdings: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = balance;
  for (const a of ASSETS) {
    const s = states.get(a)!;
    if (s.qty > 0n) e += valueOf(s.qty, latestClose.get(a)!);
  }
  return e;
}

/** Simple moving average of the last n closes, floored; null when too few. */
function sma(s: AssetState, n: number): bigint | null {
  const cs = s.closes;
  if (cs.length < n) return null;
  let sum = 0n;
  for (let i = cs.length - n; i < cs.length; i++) sum += cs[i]!;
  return sum / BigInt(n);
}

/**
 * Apply (or drop) the pending order for this asset, now that its next line
 * is here. A fill happens only when this candle closes exactly one step
 * after the order's line, at this candle's open — the ledger's own rule.
 */
function applyPending(a: Asset, cd: { t: number; o: bigint }): void {
  const s = states.get(a)!;
  const p = s.pending;
  s.pending = null;
  if (p === null) return;
  if (cd.t !== p.t + STEP_MS) return; // rejected (no candle next step)
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * PBTC) / cd.o;
    if (q === 0n) return; // rejected (zero quantity)
    balance -= p.amount;
    s.qty += q;
    s.held = true;
    s.entry = cd.o;
    s.peak = cd.o;
  } else {
    const gross = valueOf(p.amount, cd.o);
    balance += afterFee(gross);
    s.qty -= p.amount;
    if (s.qty <= 0n) {
      s.qty = 0n;
      s.held = false;
      s.entry = 0n;
      s.peak = 0n;
    }
  }
}

/** Exit now: sell the whole position (the ledger caps the sale at it). */
function sellOut(a: Asset, t: number): string {
  const s = states.get(a)!;
  s.pending = { side: 'sell', t, amount: s.qty };
  return '{"action":"sell","pct":100}';
}

/** Should this position be closed on this candle? Stop, trailing stop. */
function exitSignal(s: AssetState, close: bigint): boolean {
  if (s.entry > 0n && close * 10_000n < s.entry * BigInt(10_000 - STOP_BP)) return true;
  if (s.peak > 0n && close * 10_000n < s.peak * BigInt(10_000 - TRAIL_BP)) return true;
  return false;
}

/**
 * Entry: the fast average has just crossed above the slow one — the fast
 * average over closes up to this candle is above the slow one, while over
 * closes up to the previous candle it was at or below. A plain "fast above
 * slow" stays true for the whole trend and would re-enter after every
 * exit; the crossing fires once, at the trend's start.
 */
function entrySignal(s: AssetState): boolean {
  const cs = s.closes;
  if (cs.length < SLOW_LEN + 2) return false;
  const fast = sma(s, FAST_LEN);
  const slow = sma(s, SLOW_LEN);
  if (fast === null || slow === null || fast <= slow) return false;
  let prevFastSum = 0n;
  for (let i = cs.length - FAST_LEN - 1; i < cs.length - 1; i++) prevFastSum += cs[i]!;
  let prevSlowSum = 0n;
  for (let i = cs.length - SLOW_LEN - 1; i < cs.length - 1; i++) prevSlowSum += cs[i]!;
  const prevFast = prevFastSum / BigInt(FAST_LEN);
  const prevSlow = prevSlowSum / BigInt(SLOW_LEN);
  return prevFast <= prevSlow;
}

/** The decision for one candle line. */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !ASSETS.includes(asset as Asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as Asset;
  const s = states.get(a)!;
  const o = BigInt(open);
  const k = BigInt(close);
  if (lastT === null || (t as number) !== lastT) {
    if (lastT !== null) step += 1;
    lastT = t as number;
  }
  latestClose.set(a, k);
  applyPending(a, { t: t as number, o });
  s.closes.push(k);
  if (s.held && k > s.peak) s.peak = k;

  // Portfolio guard: on a 2% drawdown from the equity peak, liquidate this
  // asset and pause all new entries for 12 steps. It re-arms only after
  // the pause expires, so a falling market cannot keep re-triggering it.
  const eq = equity();
  if (eq > equityPeak) equityPeak = eq;
  const ddPpm = equityPeak > 0n ? Number(((equityPeak - eq) * 1_000_000n) / equityPeak) : 0;
  if (ddPpm >= GUARD_PPM && step >= pausedUntilStep) {
    pausedUntilStep = step + GUARD_PAUSE_STEPS;
    if (s.held && s.pending === null) return sellOut(a, t as number);
    return HOLD;
  }
  if (step < pausedUntilStep) return HOLD;

  if (s.held) {
    if (s.pending === null && exitSignal(s, k)) return sellOut(a, t as number);
    return HOLD;
  }
  if (s.pending !== null) return HOLD;
  if (!entrySignal(s)) return HOLD;

  const heldCount = ASSETS.reduce((n, b) => n + (states.get(b)!.held ? 1 : 0), 0);
  const pendingBuys = ASSETS.reduce(
    (n, b) => n + (states.get(b)!.pending?.side === 'buy' ? 1 : 0),
    0,
  );
  if (heldCount + pendingBuys >= MAX_POSITIONS) return HOLD;
  const spend = (equity() * BigInt(BUY_PCT)) / 100n;
  const reserved = ASSETS.reduce(
    (sum, b) => {
      const p = states.get(b)!.pending;
      return p !== null && p.side === 'buy' ? sum + p.amount : sum;
    },
    0n,
  );
  if (spend > balance - reserved) return HOLD;
  s.pending = { side: 'buy', t: t as number, amount: spend };
  return `{"action":"buy","pct":${BUY_PCT}}`;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r"
 * stays inside its line (the replay never sends one), an empty line is a
 * line, and a last line with no newline is yielded too. Each is answered
 * before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${decide(line)}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
