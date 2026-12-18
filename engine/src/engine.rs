//! Bar-by-bar backtester modelled on TradingView's broker emulator:
//! - the strategy runs on each bar's close; market orders fill at the NEXT bar's open (no lookahead),
//!   or at that close with `process_orders_on_close`
//! - resting orders (limit/stop/stop-limit entries, SL/TP/trailing exits) fill in the order price
//!   reaches them along the intrabar path: open -> high -> low -> close if the high is nearer the
//!   open, else open -> low -> high -> close. A gap through a level fills at the open.
//! - slippage hits market and stop fills, not limits; commission is a percent of traded value per side
//! - positions are lists of named entries (lots): pyramiding, FIFO closes, partial exits,
//!   one `strategy.exit` bracket per exit id, as in Pine
//! Trading costs beyond TradingView's model (all default off, so results match TradingView):
//! - spread: bars are mid prices; buys fill at the ask and sells at the bid, resting orders trigger
//!   on the side they execute on, and open positions are marked at their liquidation price
//! - execution delay: market orders fill where price is `delay` later along the intrabar path
//!   (resting orders already sit at the broker, so they don't wait)
//! - swap/financing: annual % of notional per rollover held (triple on one weekday)
//! - bar magnifier: with lower-timeframe bars, the intrabar path is the real sequence of those bars
//!   (each walked open -> nearer extreme -> far extreme -> close, gaps between them fill at their open)
//!   instead of one assumed path, which decides bars where both a stop and a target were in range
//! - optional jitter: spread, slippage and delay drawn per fill/bar from ranges, Gaussian price noise
use crate::rng::Rng;
use serde::{Deserialize, Serialize};

const EPS: f64 = 1e-9;
/// Margin close-out: equity at or below this fraction of used margin liquidates everything (ESMA retail CFD rule).
const STOP_OUT: f64 = 0.5;

/// `time` is the exchange's wall clock (what charts show and trades report);
/// `utc` is the real instant (Pine's `time`, timezone math). Without `utc` the two are taken as equal.
#[derive(Deserialize, Clone, Copy, Debug, Default)]
pub struct Bar {
    pub time: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    #[serde(default)]
    pub volume: f64,
    #[serde(default)]
    pub utc: Option<i64>,
}

impl Bar {
    pub fn utc(&self) -> i64 {
        self.utc.unwrap_or(self.time)
    }
}

#[derive(Deserialize, Clone, Copy, PartialEq, Debug, Default)]
#[serde(rename_all = "snake_case")]
pub enum QtyType {
    PercentOfEquity,
    #[default]
    Fixed,
    Cash,
}

/// Spread multiplier inside a daily window (minutes from local midnight in `tz`), Monday to Friday.
/// `start > end` wraps past midnight.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SpreadWindow {
    pub start: u32,
    pub end: u32,
    pub mult: f64,
    pub tz: String,
}

fn one() -> usize {
    1
}
fn one_f() -> f64 {
    1.0
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub initial_capital: f64,
    pub qty_type: QtyType,
    pub qty: f64,
    pub commission_pct: f64,
    pub slippage_ticks: f64,
    pub mintick: f64,
    pub stop_loss_pct: Option<f64>,
    pub take_profit_pct: Option<f64>,
    pub trailing_pct: Option<f64>,
    /// Fill market orders at the signal bar's close instead of the next open (Pine's process_orders_on_close).
    #[serde(default)]
    pub process_orders_on_close: bool,
    /// Max open entries in one direction (Pine `pyramiding`; 0 and 1 both mean one).
    #[serde(default = "one")]
    pub pyramiding: usize,
    /// Currency value of a 1.0 price move for 1 unit of qty (futures multiplier, e.g. 2 for MNQ).
    #[serde(default = "one_f")]
    pub pointvalue: f64,
    /// Account leverage (50 = 1:50). None = no margin model (TradingView default behaviour).
    /// Multiplies %-of-equity and cash sizing; positions are stopped out at `STOP_OUT` of used margin.
    #[serde(default)]
    pub leverage: Option<f64>,
    /// Full bid/ask spread in price units (bars are mids). With `spread_max`, each bar draws it from [spread, spread_max].
    #[serde(default)]
    pub spread: f64,
    #[serde(default)]
    pub spread_max: Option<f64>,
    #[serde(default)]
    pub spread_windows: Vec<SpreadWindow>,
    /// With a max, each market/stop fill draws its slippage from [slippage_ticks, slippage_max] ticks.
    #[serde(default)]
    pub slippage_max: Option<f64>,
    /// Market-order latency in ms, optionally drawn per fill from [delay_ms, delay_max_ms].
    #[serde(default)]
    pub delay_ms: f64,
    #[serde(default)]
    pub delay_max_ms: Option<f64>,
    /// Bar length for the delay model (seconds); 0 = inferred from the data.
    #[serde(default)]
    pub bar_seconds: f64,
    /// Gaussian σ (ticks) added to market and stop fill prices.
    #[serde(default)]
    pub price_noise_ticks: f64,
    /// Overnight financing, annual % of notional (positive = you pay), charged per rollover held.
    #[serde(default)]
    pub swap_long_pct: f64,
    #[serde(default)]
    pub swap_short_pct: f64,
    /// Rollover time: minutes after local midnight in `swap_tz` (default 17:00 New York).
    #[serde(default)]
    pub rollover_minute: Option<u32>,
    #[serde(default)]
    pub swap_tz: Option<String>,
    /// Weekday charged 3 nights for the weekend, 0 = Monday (FX: Wednesday = 2; index/metal CFDs: Friday = 4).
    #[serde(default)]
    pub swap_triple_day: Option<u32>,
    #[serde(default)]
    pub seed: u64,
    /// Research filter: only open new entries in these sessions (see features::session); empty = any.
    /// Judged at the fill time of an order placed on this bar's close. Ignored on daily bars.
    #[serde(default)]
    pub sessions: Vec<String>,
    /// bar magnifier: a chart bar's lower-timeframe bars are those with utc in [bar + offset, next bar + offset)
    /// (daily futures sessions start the evening before their date)
    #[serde(default)]
    pub magnifier_offset: i64,
}

/// Order price type: neither = market, limit, stop, or both = stop-limit.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Price {
    pub limit: Option<f64>,
    pub stop: Option<f64>,
}

/// `strategy.exit`: a bracket (stop / limit / trailing) for one entry id, or the whole position.
/// Ticks are relative to the covered entries' price. Filling any leg completes the order.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ExitSpec {
    pub id: String,
    pub from: Option<String>,
    pub qty: Option<f64>,
    pub qty_pct: Option<f64>,
    pub stop: Option<f64>,
    pub limit: Option<f64>,
    pub loss_ticks: Option<f64>,
    pub profit_ticks: Option<f64>,
    pub trail_price: Option<f64>,
    pub trail_points: Option<f64>,
    pub trail_offset: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Order {
    /// `strategy.entry`: reverses an opposite position, respects pyramiding. qty None = default sizing.
    Entry { id: String, dir: f64, qty: Option<f64>, price: Price },
    /// `strategy.order`: raw order netted against the position, ignores pyramiding.
    Raw { id: String, dir: f64, qty: Option<f64>, price: Price },
    /// `strategy.close` (id) / `strategy.close_all` (None).
    Close { id: Option<String>, qty: Option<f64>, qty_pct: Option<f64>, immediately: bool },
    Exit(ExitSpec),
    /// `strategy.cancel` (id) / `strategy.cancel_all` (None): drops unfilled orders.
    Cancel(Option<String>),
}

/// An open entry, for Pine's strategy.opentrades.* functions.
pub struct OpenTrade {
    pub id: String,
    pub dir: f64,
    pub qty: f64,
    pub price: f64,
    pub bar: usize,
    pub commission: f64,
    pub profit: f64,
}

/// Account state the strategy can read on the current close (Pine's strategy.* variables).
#[derive(Default)]
pub struct Ctx<'a> {
    pub pointvalue: f64,
    pub closed: &'a [Trade],
    pub open: Vec<OpenTrade>,
    pub position_size: f64,
    pub avg_price: f64,
    pub equity: f64,
    pub mintick: f64,
    pub initial_capital: f64,
    pub open_trades: usize,
    pub closed_trades: usize,
    pub net_profit: f64,
    pub open_profit: f64,
    pub gross_profit: f64,
    pub gross_loss: f64,
    pub win_trades: usize,
    pub loss_trades: usize,
}

pub trait Strategy {
    fn on_bar(&mut self, i: usize, bars: &[Bar], ctx: &Ctx, orders: &mut Vec<Order>) -> Result<(), String>;
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Trade {
    pub id: usize,
    pub entry_bar: usize,
    pub exit_bar: usize,
    pub direction: &'static str,
    pub entry_signal: String,
    pub exit_signal: String,
    pub entry_time: i64,
    pub exit_time: i64,
    pub entry_price: f64,
    pub exit_price: f64,
    pub qty: f64,
    pub pnl: f64,
    pub pnl_pct: f64,
    pub commission: f64,
    /// TP | SL | Trail | Signal | Reverse | Open (still open at the last bar, not counted in metrics)
    pub exit_reason: &'static str,
    /// bar whose close generated the entry order
    pub signal_bar: usize,
    /// maximum favorable / adverse excursion from the entry price while open (price units, >= 0, mid prices)
    pub mfe: f64,
    pub mae: f64,
    /// first stop / target level seen protecting the entry
    pub init_stop: Option<f64>,
    pub init_target: Option<f64>,
    /// spread + slippage + delay paid on both fills ($, already inside pnl)
    pub costs: f64,
    /// financing charged while open ($, already inside pnl)
    pub swap: f64,
    /// the exit bar had both this trade's stop and its target within its range
    pub ambiguous: bool,
    /// the exit bar was walked with lower-timeframe data (bar magnifier)
    pub magnified: bool,
}

/// What trading costs took, all fills ($).
#[derive(Serialize, Debug, Default, Clone)]
pub struct Costs {
    pub commission: f64,
    pub spread: f64,
    pub slippage: f64,
    pub delay: f64,
    pub swap: f64,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    pub net_pnl: f64,
    pub total_return_pct: f64,
    pub win_rate_pct: f64,
    pub profit_factor: Option<f64>,
    pub max_drawdown: f64,
    pub max_drawdown_pct: f64,
    pub sharpe: Option<f64>,
    pub total_trades: usize,
    pub winning_trades: usize,
    pub losing_trades: usize,
    pub avg_trade: f64,
    pub largest_win: f64,
    pub largest_loss: f64,
    pub commission_paid: f64,
    pub open_pnl: f64,
}

pub struct Report {
    pub metrics: Metrics,
    pub trades: Vec<Trade>,
    pub equity: Vec<(i64, f64)>,
    pub costs: Costs,
    /// bars walked with lower-timeframe data
    pub magnified_bars: usize,
    /// bars whose lower-timeframe data didn't reproduce their open/high/low (assumed path used instead)
    pub unmatched_bars: usize,
}

/// One open entry (or what's left of it after partial exits).
struct Lot {
    id: String,
    dir: f64,
    qty: f64,
    /// quantity at entry (qty_percent exits refer to it)
    orig: f64,
    price: f64,
    time: i64,
    bar: usize,
    /// entry commission not yet attributed to a closed trade
    comm: f64,
    sig: usize,
    /// mid-price extremes while open
    hi: f64,
    lo: f64,
    stop: Option<f64>,
    target: Option<f64>,
    /// financing not yet attributed to a closed trade
    swap: f64,
    /// spread + slippage + delay per unit on the entry fill
    cost_u: f64,
}

/// Unfilled priced entry order.
struct Pending {
    id: String,
    dir: f64,
    qty: f64,
    price: Price,
    raw: bool,
    /// stop-limit whose stop has triggered (now a limit order)
    triggered: bool,
    placed: usize,
}

struct ExitOrd {
    spec: ExitSpec,
    /// the panel's SL/TP/trailing %: covers the whole position, never consumed
    panel: bool,
    /// has covered lots at some point; removed once they are gone
    armed: bool,
    trail_on: bool,
    extreme: f64,
}

#[derive(Clone, Copy)]
enum Hit {
    Pending(usize),
    Exit(usize, &'static str),
}

/// A resting order's trigger: side +1 buy / -1 sell; stop triggers at price >= level for buys,
/// limit at price <= level for buys (mirrored for sells).
struct Trigger {
    hit: Hit,
    side: f64,
    stop: bool,
    level: f64,
}

impl Trigger {
    fn holds(&self, price: f64) -> bool {
        let d = self.side * (price - self.level);
        if self.stop { d >= 0.0 } else { d <= 0.0 }
    }
    fn on_up_move(&self) -> bool {
        self.stop == (self.side > 0.0)
    }
}

/// The fill being executed: its mid price, the bar that ordered it, and its adverse costs per unit.
#[derive(Clone, Copy, Default)]
struct Fill {
    mid: f64,
    sig: usize,
    spread: f64,
    slip: f64,
    delay: f64,
}

struct Sim<'a> {
    s: &'a Settings,
    bars: &'a [Bar],
    /// index of the bar being processed
    bar: usize,
    cash: f64,
    lots: Vec<Lot>,
    pending: Vec<Pending>,
    exits: Vec<ExitOrd>,
    trades: Vec<Trade>,
    rng: Rng,
    /// half spread on the current bar
    h: f64,
    fx: Fill,
    costs: Costs,
    bar_secs: f64,
    /// the bar being walked, and whether its path comes from lower-timeframe bars
    now: Bar,
    magnified: bool,
    /// set while an exit fires on a bar where its stop and target were both in range
    ambiguous: bool,
}

impl Sim<'_> {
    fn dir(&self) -> f64 {
        self.lots.first().map_or(0.0, |l| l.dir)
    }
    /// Open profit at liquidation prices (longs sell at the bid, shorts buy at the ask).
    fn upnl(&self, price: f64) -> f64 {
        self.lots.iter().map(|l| l.dir * (price - l.dir * self.h - l.price) * l.qty).sum::<f64>() * self.s.pointvalue
    }
    /// Fill price on `side` (+1 buy) for mid `mid`; `delayed` is the mid after execution latency.
    /// Market and stop fills (`slipped`) pay slippage and noise; limits fill at their price.
    fn price(&mut self, side: f64, mid: f64, delayed: f64, slipped: bool) -> f64 {
        let s = self.s;
        let (slip, noise) = if slipped {
            let slip = self.rng.range(s.slippage_ticks, s.slippage_max) * s.mintick;
            let noise = if s.price_noise_ticks > 0.0 { self.rng.gauss() * s.price_noise_ticks * s.mintick } else { 0.0 };
            (slip, noise)
        } else {
            (0.0, 0.0)
        };
        self.fx = Fill { mid: delayed, sig: self.fx.sig, spread: self.h, slip: slip + side * noise, delay: side * (delayed - mid) };
        delayed + side * (self.h + slip) + noise
    }
    /// Mid price after a sampled latency, moving along bar `k`'s path from `from`.
    fn delayed(&mut self, from: f64, k: usize) -> f64 {
        let s = self.s;
        let Some(b) = self.bars.get(k) else { return from };
        if s.delay_ms <= 0.0 && s.delay_max_ms.is_none_or(|m| m <= 0.0) || self.bar_secs <= 0.0 {
            return from;
        }
        let f = self.rng.range(s.delay_ms, s.delay_max_ms) / 1000.0 / self.bar_secs;
        from + path_price(b, f) - b.open
    }
    /// Charges financing for `nights` rollovers, marking positions at `mark`.
    fn swap(&mut self, mark: f64, nights: f64) {
        let s = self.s;
        for l in &mut self.lots {
            let rate = if l.dir > 0.0 { s.swap_long_pct } else { s.swap_short_pct };
            let fee = l.qty * mark * s.pointvalue * rate / 100.0 / 365.0 * nights;
            l.swap += fee;
            self.cash -= fee;
            self.costs.swap += fee;
        }
    }
    /// (direction, qty, average price) of the lots an exit order covers.
    fn covered(&self, spec: &ExitSpec) -> Option<(f64, f64, f64)> {
        let (mut q, mut pq, mut d) = (0.0, 0.0, 0.0);
        for l in self.lots.iter().filter(|l| spec.from.as_ref().is_none_or(|f| &l.id == f)) {
            (q, pq, d) = (q + l.qty, pq + l.price * l.qty, l.dir);
        }
        (q > EPS).then(|| (d, q, pq / q))
    }

    /// Liquidates the whole position if price reached the stop-out level on bar `b`.
    // ponytail: checked once after the bar's fills against the bar's extreme, not interleaved with
    // resting exits along the path; a stop beyond the stop-out level fills first at its own price.
    fn margin_call(&mut self, b: &Bar, lev: f64) {
        let d = self.dir();
        if d == 0.0 {
            return;
        }
        let pv = self.s.pointvalue;
        let q: f64 = self.lots.iter().map(|l| l.qty).sum();
        let pq: f64 = self.lots.iter().map(|l| l.price * l.qty).sum();
        // equity(p) = cash + d*pv*(Q*(p - d*h) - pq) hits STOP_OUT * Q*p*pv/lev at:
        let p = (self.cash - pv * (d * pq + self.h * q)) / (q * pv * (STOP_OUT / lev - d));
        let hit = if d > 0.0 { b.low <= p } else { b.high >= p };
        if !hit || !p.is_finite() {
            return;
        }
        // a gap through the level fills at the open
        let mid = if d > 0.0 { p.min(b.open) } else { p.max(b.open) };
        self.fx.sig = self.bar;
        let px = self.price(-d, mid, mid, true);
        self.close(None, None, px, b.time, "Margin call", "Margin call");
    }

    fn book(&mut self, qty: f64, comm: f64) {
        let (f, u) = (self.fx, qty * self.s.pointvalue);
        self.costs.commission += comm;
        self.costs.spread += f.spread * u;
        self.costs.slippage += f.slip * u;
        self.costs.delay += f.delay * u;
    }

    fn open(&mut self, id: &str, dir: f64, qty: f64, px: f64, time: i64) {
        let comm = qty * px * self.s.pointvalue * self.s.commission_pct / 100.0;
        self.cash -= comm;
        self.book(qty, comm);
        let f = self.fx;
        self.lots.push(Lot {
            id: id.into(),
            dir,
            qty,
            orig: qty,
            price: px,
            time,
            bar: self.bar,
            comm,
            sig: f.sig,
            hi: f.mid,
            lo: f.mid,
            stop: None,
            target: None,
            swap: 0.0,
            cost_u: f.spread + f.slip + f.delay,
        });
        self.brackets();
    }

    /// Closes up to `qty` (None = all) of the lots matching `from` (None = all), oldest first.
    fn close(&mut self, from: Option<&str>, qty: Option<f64>, px: f64, time: i64, reason: &'static str, signal: &str) {
        let mut left = qty.unwrap_or(f64::INFINITY);
        let mut k = 0;
        while k < self.lots.len() && left > EPS {
            if from.is_some_and(|f| self.lots[k].id != f) {
                k += 1;
                continue;
            }
            let f = self.fx;
            let lot = &mut self.lots[k];
            (lot.hi, lot.lo) = (lot.hi.max(f.mid), lot.lo.min(f.mid));
            let q = lot.qty.min(left);
            let entry_comm = lot.comm * q / lot.qty;
            let swap = lot.swap * q / lot.qty;
            let pv = self.s.pointvalue;
            let exit_comm = q * px * pv * self.s.commission_pct / 100.0;
            let gross = lot.dir * (px - lot.price) * q * pv;
            let pnl = gross - entry_comm - exit_comm - swap;
            let (mfe, mae) = excursions(lot);
            let trade = Trade {
                id: self.trades.len() + 1,
                entry_bar: lot.bar,
                exit_bar: self.bar,
                direction: if lot.dir > 0.0 { "Long" } else { "Short" },
                entry_signal: lot.id.clone(),
                exit_signal: signal.into(),
                entry_time: lot.time,
                exit_time: time,
                entry_price: lot.price,
                exit_price: px,
                qty: q,
                pnl,
                pnl_pct: pnl / (lot.price * q * pv) * 100.0,
                commission: entry_comm + exit_comm,
                exit_reason: reason,
                signal_bar: lot.sig,
                mfe,
                mae,
                init_stop: lot.stop,
                init_target: lot.target,
                costs: (lot.cost_u + f.spread + f.slip + f.delay) * q * pv,
                swap,
                ambiguous: self.ambiguous,
                magnified: self.magnified,
            };
            (lot.qty, lot.comm, lot.swap) = (lot.qty - q, lot.comm - entry_comm, lot.swap - swap);
            if lot.qty <= EPS {
                self.lots.remove(k);
            } else {
                k += 1;
            }
            self.cash += gross - exit_comm;
            self.book(q, exit_comm);
            self.trades.push(trade);
            left -= q;
        }
    }

    /// Fills an entry (`raw` = strategy.order) at `px`.
    fn fill_entry(&mut self, id: &str, dir: f64, qty: f64, raw: bool, px: f64, time: i64) {
        let cur = self.dir();
        if raw {
            let mut q = qty;
            if cur != 0.0 && cur != dir {
                let pos: f64 = self.lots.iter().map(|l| l.qty).sum();
                let c = q.min(pos);
                self.close(None, Some(c), px, time, "Signal", id);
                q -= c;
            }
            if q > EPS {
                self.open(id, dir, q, px, time);
            }
            return;
        }
        if cur == dir {
            if self.lots.len() >= self.s.pyramiding.max(1) {
                return;
            }
        } else if cur != 0.0 {
            self.close(None, None, px, time, "Reverse", id);
        }
        self.open(id, dir, qty, px, time);
    }

    /// Market order execution at mid `base` (the bar's open, or its close); latency moves along bar `path_bar`.
    fn market(&mut self, o: &Order, qty: f64, base: f64, time: i64, path_bar: usize) {
        match o {
            Order::Entry { id, dir, .. } | Order::Raw { id, dir, .. } => {
                let d = self.delayed(base, path_bar);
                let px = self.price(*dir, base, d, true);
                self.fill_entry(id, *dir, qty, matches!(o, Order::Raw { .. }), px, time);
            }
            Order::Close { id, qty, qty_pct, .. } => {
                let d = self.dir();
                if d == 0.0 {
                    return;
                }
                let matching: f64 = self.lots.iter().filter(|l| id.as_ref().is_none_or(|i| &l.id == i)).map(|l| l.qty).sum();
                let q = qty.or(qty_pct.map(|p| matching * p / 100.0));
                let dm = self.delayed(base, path_bar);
                let px = self.price(-d, base, dm, true);
                self.close(id.as_deref(), q, px, time, "Signal", "Close");
            }
            Order::Exit(_) | Order::Cancel(_) => {}
        }
    }

    /// Order placement on the bar close: priced orders rest, exits/cancels apply now, market orders queue.
    fn place(&mut self, o: Order, qty: f64, queue: &mut Vec<(Order, f64, usize)>, close: f64, time: i64) {
        let raw = matches!(o, Order::Raw { .. });
        match o {
            Order::Entry { id, dir, price, .. } | Order::Raw { id, dir, price, .. } if price.limit.is_some() || price.stop.is_some() => {
                self.pending.retain(|p| p.id != id);
                self.pending.push(Pending { id, dir, qty, price, raw, triggered: false, placed: self.bar });
            }
            Order::Exit(spec) => match self.exits.iter_mut().find(|e| !e.panel && e.spec.id == spec.id) {
                Some(e) => {
                    if e.spec.from != spec.from {
                        (e.armed, e.trail_on, e.extreme) = (false, false, f64::NAN);
                    }
                    e.spec = spec;
                }
                None => self.exits.push(ExitOrd { spec, panel: false, armed: false, trail_on: false, extreme: f64::NAN }),
            },
            Order::Cancel(id) => {
                self.pending.retain(|p| id.as_ref().is_some_and(|i| &p.id != i));
                self.exits.retain(|e| e.panel || id.as_ref().is_some_and(|i| &e.spec.id != i));
            }
            Order::Close { immediately: true, .. } => {
                self.fx.sig = self.bar;
                self.market(&o, qty, close, time, self.bar + 1)
            }
            o => {
                if let Order::Entry { id, .. } | Order::Raw { id, .. } = &o {
                    self.pending.retain(|p| &p.id != id); // a market entry replaces a pending one with the same id
                }
                queue.push((o, qty, self.bar));
            }
        }
    }

    /// Quantity exit order `k` may close. Like TradingView, the exits of one entry split its quantity
    /// in the order they were placed; an exit without qty takes what the others leave.
    fn allotment(&self, k: usize) -> f64 {
        let e = &self.exits[k];
        let Some((_, covered, _)) = self.covered(&e.spec) else { return 0.0 };
        if e.panel {
            return covered;
        }
        let orig: f64 = self.lots.iter().filter(|l| e.spec.from.as_ref().is_none_or(|f| &l.id == f)).map(|l| l.orig).sum();
        let mut left = covered;
        for (j, o) in self.exits.iter().enumerate().take(k + 1) {
            if o.panel || o.spec.from != e.spec.from {
                continue;
            }
            let want = match (o.spec.qty, o.spec.qty_pct) {
                (Some(q), _) => q,
                (None, Some(p)) => orig * p / 100.0,
                _ => left,
            };
            let got = want.min(left);
            if j == k {
                return got;
            }
            left -= got;
        }
        0.0
    }

    /// Trailing activation: None = no trailing; Some(None) = active at once; Some(Some(level)).
    fn trail_activation(&self, e: &ExitOrd, d: f64, base: f64) -> Option<Option<f64>> {
        if e.panel {
            return self.s.trailing_pct.map(|_| None);
        }
        let x = &e.spec;
        x.trail_offset?;
        match (x.trail_price, x.trail_points) {
            (Some(p), _) => Some(Some(p)),
            (None, Some(t)) => Some(Some(base + d * t * self.s.mintick)),
            _ => None,
        }
    }

    /// Exit order `k`'s (direction, stop, limit, trailing stop) levels, for the lots it covers now.
    fn levels(&self, k: usize) -> Option<(f64, Option<f64>, Option<f64>, Option<f64>)> {
        let e = &self.exits[k];
        let (d, _, base) = self.covered(&e.spec)?;
        let t = self.s.mintick;
        let (stop, limit, trail) = if e.panel {
                let s = self.s;
                (
                    s.stop_loss_pct.map(|p| base * (1.0 - d * p / 100.0)),
                    s.take_profit_pct.map(|p| base * (1.0 + d * p / 100.0)),
                    s.trailing_pct.filter(|_| e.trail_on).map(|p| e.extreme * (1.0 - d * p / 100.0)),
                )
            } else {
                let x = &e.spec;
                // several stops/limits in one bracket: the one closest to price wins
                let pick = |a: Option<f64>, b: Option<f64>, closest_is_max: bool| match (a, b) {
                    (Some(a), Some(b)) => Some(if closest_is_max { a.max(b) } else { a.min(b) }),
                    (a, b) => a.or(b),
                };
                (
                    pick(x.stop, x.loss_ticks.map(|l| base - d * l * t), d > 0.0),
                    pick(x.limit, x.profit_ticks.map(|p| base + d * p * t), d < 0.0),
                    x.trail_offset.filter(|_| e.trail_on).map(|o| e.extreme - d * o * t),
                )
            };
        Some((d, stop, limit, trail))
    }

    /// Live triggers of all resting orders, as mid-price levels (buys execute at the ask, sells at the bid).
    fn triggers(&self) -> Vec<Trigger> {
        let mut out = vec![];
        for k in 0..self.exits.len() {
            if self.allotment(k) <= EPS {
                continue;
            }
            let Some((d, stop, limit, trail)) = self.levels(k) else { continue };
            for (level, stop, why) in [(stop, true, "SL"), (trail, true, "Trail"), (limit, false, "TP")] {
                if let Some(level) = level {
                    out.push(Trigger { hit: Hit::Exit(k, why), side: -d, stop, level: level + d * self.h });
                }
            }
        }
        for (k, p) in self.pending.iter().enumerate() {
            let stop = p.price.stop.is_some() && !p.triggered;
            let level = if stop { p.price.stop } else { p.price.limit };
            if let Some(level) = level {
                out.push(Trigger { hit: Hit::Pending(k), side: p.dir, stop, level: level - p.dir * self.h });
            }
        }
        out
    }

    /// Records each lot's first stop and target (for R multiples and trade forensics).
    fn brackets(&mut self) {
        for li in 0..self.lots.len() {
            if self.lots[li].stop.is_some() && self.lots[li].target.is_some() {
                continue;
            }
            let (mut st, mut tg): (Option<f64>, Option<f64>) = (None, None);
            for k in 0..self.exits.len() {
                let e = &self.exits[k];
                if !e.panel && e.spec.from.as_ref().is_some_and(|f| *f != self.lots[li].id) {
                    continue;
                }
                let Some((d, stop, limit, trail)) = self.levels(k) else { continue };
                // the level that would trigger first
                if let Some(v) = stop.or(trail) {
                    st = Some(st.map_or(v, |x| if d > 0.0 { x.max(v) } else { x.min(v) }));
                }
                if let Some(v) = limit {
                    tg = Some(tg.map_or(v, |x| if d > 0.0 { x.min(v) } else { x.max(v) }));
                }
            }
            let l = &mut self.lots[li];
            (l.stop, l.target) = (l.stop.or(st), l.target.or(tg));
        }
    }

    /// Next order to fill moving from `cur` to `z`, and its fill base price.
    /// Anything already through its level at `cur` fills at `cur` (gaps).
    fn next_fill(&self, cur: f64, z: f64) -> Option<(Hit, f64)> {
        let ts = self.triggers();
        if let Some(t) = ts.iter().find(|t| t.holds(cur)) {
            return Some((t.hit, cur));
        }
        let up = z > cur;
        let (lo, hi) = if up { (cur, z) } else { (z, cur) };
        ts.iter()
            .filter(|t| z != cur && t.on_up_move() == up && t.level >= lo && t.level <= hi)
            .min_by(|a, b| if up { a.level.total_cmp(&b.level) } else { b.level.total_cmp(&a.level) })
            .map(|t| (t.hit, t.level))
    }

    fn fire(&mut self, hit: Hit, base: f64, time: i64) {
        match hit {
            Hit::Pending(k) => {
                let mut p = self.pending.remove(k);
                if let (Some(_), Some(limit), false) = (p.price.stop, p.price.limit, p.triggered) {
                    // stop-limit: the stop turns it into a limit order
                    p.triggered = true;
                    if p.dir * (base + p.dir * self.h - limit) > 0.0 {
                        self.pending.push(p);
                        return;
                    }
                }
                self.fx.sig = p.placed;
                let px = self.price(p.dir, base, base, p.price.limit.is_none());
                self.fill_entry(&p.id, p.dir, p.qty, p.raw, px, time);
            }
            Hit::Exit(k, why) => {
                let b = self.now;
                let inside = |v: Option<f64>| v.is_some_and(|v| v >= b.low && v <= b.high);
                self.ambiguous = self.levels(k).is_some_and(|(_, stop, limit, trail)| inside(limit) && (inside(stop) || inside(trail)));
                let qty = self.allotment(k);
                let e = &self.exits[k];
                let Some((d, _, _)) = self.covered(&e.spec) else { return };
                let px = self.price(-d, base, base, why != "TP");
                let e = &self.exits[k];
                let (from, signal, panel) = (e.spec.from.clone(), if e.panel { why.to_string() } else { e.spec.id.clone() }, e.panel);
                if !panel {
                    self.exits.remove(k);
                }
                self.close(from.as_deref(), Some(qty), px, time, why, &signal);
                self.ambiguous = false;
            }
        }
    }

    /// Trailing extremes and activation, and the lots' excursions, after price reached `price`.
    fn track(&mut self, price: f64) {
        for l in &mut self.lots {
            (l.hi, l.lo) = (l.hi.max(price), l.lo.min(price));
        }
        for k in 0..self.exits.len() {
            let Some((d, _, base)) = self.covered(&self.exits[k].spec) else { continue };
            let act = self.trail_activation(&self.exits[k], d, base);
            let e = &mut self.exits[k];
            if !e.armed || e.extreme.is_nan() {
                (e.armed, e.extreme) = (true, base);
            }
            match act {
                Some(None) => e.trail_on = true,
                Some(Some(a)) if !e.trail_on && d * (price - a) >= 0.0 => e.trail_on = true,
                _ => {}
            }
            if e.trail_on && d * (price - e.extreme) > 0.0 {
                e.extreme = price;
            }
        }
    }

    /// Walks the bar's intrabar path: the assumed one, or the lower-timeframe bars `sub` in order
    /// (a jump to each one's open is a gap: orders already through their level fill there).
    fn walk(&mut self, b: &Bar, sub: &[Bar]) {
        (self.now, self.magnified) = (*b, !sub.is_empty());
        let paths: Vec<[f64; 4]> = if sub.is_empty() { vec![path4(b)] } else { sub.iter().map(path4).collect() };
        let mut cur = b.open;
        self.track(cur);
        for (j, path) in paths.iter().enumerate() {
            if j > 0 {
                cur = path[0];
            }
            for &z in path {
                // bounded: every fill removes or converts an order
                for _ in 0..10_000 {
                    let Some((hit, px)) = self.next_fill(cur, z) else { break };
                    self.fire(hit, px, b.time);
                    cur = px;
                    self.track(cur);
                }
                cur = z;
                self.track(z);
            }
        }
    }

    /// Drops exit orders whose entries are gone; resets the panel bracket when flat.
    fn cleanup(&mut self) {
        let flat = self.lots.is_empty();
        let lots = &self.lots;
        self.exits.retain_mut(|e| {
            let covered = lots.iter().any(|l| e.spec.from.as_ref().is_none_or(|f| &l.id == f));
            if e.panel && flat {
                (e.trail_on, e.extreme, e.armed) = (false, f64::NAN, false);
            }
            e.panel || covered || !e.armed
        });
    }

    fn ctx(&self, eq: f64, close: f64) -> Ctx<'_> {
        let closed = &self.trades;
        let q: f64 = self.lots.iter().map(|l| l.qty).sum();
        let pv = self.s.pointvalue;
        Ctx {
            pointvalue: pv,
            closed,
            open: self
                .lots
                .iter()
                .map(|l| OpenTrade {
                    id: l.id.clone(),
                    dir: l.dir,
                    qty: l.qty,
                    price: l.price,
                    bar: l.bar,
                    commission: l.comm,
                    profit: l.dir * (close - l.price) * l.qty * pv - l.comm,
                })
                .collect(),
            position_size: self.lots.iter().map(|l| l.dir * l.qty).sum(),
            avg_price: if q > EPS { self.lots.iter().map(|l| l.price * l.qty).sum::<f64>() / q } else { f64::NAN },
            equity: eq,
            mintick: self.s.mintick,
            initial_capital: self.s.initial_capital,
            open_trades: self.lots.len(),
            closed_trades: closed.len(),
            net_profit: closed.iter().map(|t| t.pnl).sum(),
            open_profit: self.upnl(close),
            gross_profit: closed.iter().filter(|t| t.pnl > 0.0).map(|t| t.pnl).sum(),
            gross_loss: -closed.iter().filter(|t| t.pnl < 0.0).map(|t| t.pnl).sum::<f64>(),
            win_trades: closed.iter().filter(|t| t.pnl > 0.0).count(),
            loss_trades: closed.iter().filter(|t| t.pnl < 0.0).count(),
        }
    }
}

fn validate(bars: &[Bar], s: &Settings) -> Result<(), String> {
    let pos = |v: f64, name: &str| if v > 0.0 && v.is_finite() { Ok(()) } else { Err(format!("{name} must be > 0")) };
    pos(s.initial_capital, "initial capital")?;
    pos(s.qty, "order size")?;
    pos(s.mintick, "mintick")?;
    pos(s.pointvalue, "point value")?;
    if let Some(l) = s.leverage {
        pos(l, "leverage")?;
    }
    for (v, name) in [(s.stop_loss_pct, "stop loss %"), (s.take_profit_pct, "take profit %"), (s.trailing_pct, "trailing stop %")] {
        if let Some(v) = v {
            pos(v, name)?;
        }
    }
    if !(s.commission_pct >= 0.0 && s.slippage_ticks >= 0.0 && s.spread >= 0.0 && s.delay_ms >= 0.0 && s.price_noise_ticks >= 0.0) {
        return Err("commission, slippage, spread, delay and noise must be >= 0".into());
    }
    if s.spread_windows.iter().any(|w| !(w.mult >= 0.0) || w.start >= 1440 || w.end > 1440) {
        return Err("spread windows need 0..1440 minutes and a multiplier >= 0".into());
    }
    if bars.is_empty() {
        return Err("no bars".into());
    }
    if bars.iter().any(|b| ![b.open, b.high, b.low, b.close].iter().all(|v| v.is_finite())) {
        return Err("bars contain non-finite prices".into());
    }
    Ok(())
}

/// TradingView's assumed intrabar path: open, the extreme nearer the open, the other extreme, close.
pub fn path4(b: &Bar) -> [f64; 4] {
    if b.high - b.open < b.open - b.low { [b.open, b.high, b.low, b.close] } else { [b.open, b.low, b.high, b.close] }
}

/// Price at fraction `f` (0..1) of the bar's intrabar path length, moving at constant speed.
pub fn path_price(b: &Bar, f: f64) -> f64 {
    let path = path4(b);
    let total: f64 = path.windows(2).map(|w| (w[1] - w[0]).abs()).sum();
    let mut left = f.clamp(0.0, 1.0) * total;
    for w in path.windows(2) {
        let seg = (w[1] - w[0]).abs();
        if left <= seg {
            return w[0] + (w[1] - w[0]).signum() * left;
        }
        left -= seg;
    }
    b.close
}

fn excursions(l: &Lot) -> (f64, f64) {
    let (fav, adv) = if l.dir > 0.0 { (l.hi - l.price, l.price - l.lo) } else { (l.price - l.lo, l.hi - l.price) };
    (fav.max(0.0), adv.max(0.0))
}

fn zone(name: &str) -> Result<chrono_tz::Tz, String> {
    name.parse().map_err(|_| format!("unknown timezone '{name}'"))
}

/// Unix seconds -> local wall-clock seconds in `tz`.
pub fn local(utc: i64, tz: &chrono_tz::Tz) -> i64 {
    use chrono::{Offset, TimeZone};
    let dt = chrono::DateTime::from_timestamp(utc, 0).unwrap_or_default();
    utc + tz.offset_from_utc_datetime(&dt.naive_utc()).fix().local_minus_utc() as i64
}

/// Weekday of local seconds, 0 = Monday.
pub fn weekday(local: i64) -> u32 {
    (local.div_euclid(86_400) + 3).rem_euclid(7) as u32
}

/// Rollovers (Mon–Fri at `minute` local) in (a, b], the `triple` weekday counting 3.
fn rollovers(a: i64, b: i64, tz: &chrono_tz::Tz, minute: u32, triple: u32) -> f64 {
    let (la, lb) = (local(a, tz), local(b, tz));
    let mut n = 0.0;
    for day in la.div_euclid(86_400)..=lb.div_euclid(86_400) {
        let r = day * 86_400 + minute as i64 * 60;
        let wd = weekday(day * 86_400);
        if la < r && r <= lb && wd < 5 {
            n += if wd == triple { 3.0 } else { 1.0 };
        }
    }
    n
}

pub fn run(bars: &[Bar], s: &Settings, strat: &mut dyn Strategy) -> Result<Report, String> {
    run_ltf(bars, &[], s, strat)
}

/// `run` with a bar magnifier: `ltf` = lower-timeframe bars (by `utc`, ascending) that replace the
/// assumed intrabar path of the chart bars they fall in. Bars without them use the assumed path.
pub fn run_ltf(bars: &[Bar], ltf: &[Bar], s: &Settings, strat: &mut dyn Strategy) -> Result<Report, String> {
    validate(bars, s)?;
    let bar_secs = if s.bar_seconds > 0.0 {
        s.bar_seconds
    } else {
        bars.windows(2).take(500).map(|w| w[1].utc() - w[0].utc()).filter(|d| *d > 0).min().unwrap_or(0) as f64
    };
    let mut sim = Sim {
        s,
        bars,
        bar: 0,
        cash: s.initial_capital,
        lots: vec![],
        pending: vec![],
        exits: vec![],
        trades: vec![],
        rng: Rng(s.seed ^ 0xC057),
        h: 0.0,
        fx: Fill::default(),
        costs: Costs::default(),
        bar_secs,
        now: bars[0],
        magnified: false,
        ambiguous: false,
    };
    let (mut lj, mut magnified_bars, mut unmatched_bars) = (0usize, 0usize, 0usize);
    // lower-timeframe bars are only trusted when they rebuild the chart bar (sessions and sources can differ)
    let tol = 2.0 * s.mintick + 1e-9;
    let rebuilds = |b: &Bar, sub: &[Bar]| {
        let hi = sub.iter().map(|x| x.high).fold(f64::MIN, f64::max);
        let lo = sub.iter().map(|x| x.low).fold(f64::MAX, f64::min);
        (sub[0].open - b.open).abs() <= tol && (hi - b.high).abs() <= tol && (lo - b.low).abs() <= tol
    };
    if s.stop_loss_pct.is_some() || s.take_profit_pct.is_some() || s.trailing_pct.is_some() {
        sim.exits.push(ExitOrd { spec: ExitSpec::default(), panel: true, armed: false, trail_on: false, extreme: f64::NAN });
    }
    let windows = s.spread_windows.iter().map(|w| Ok((zone(&w.tz)?, w))).collect::<Result<Vec<_>, String>>()?;
    let swap_tz = zone(s.swap_tz.as_deref().unwrap_or("America/New_York"))?;
    let (roll_min, triple) = (s.rollover_minute.unwrap_or(17 * 60), s.swap_triple_day.unwrap_or(2));
    let swapping = s.swap_long_pct != 0.0 || s.swap_short_pct != 0.0;
    let mut queue: Vec<(Order, f64, usize)> = vec![];
    let mut orders = vec![];
    let mut equity = Vec::with_capacity(bars.len());
    let (mut peak, mut max_dd, mut max_dd_pct) = (s.initial_capital, 0.0_f64, 0.0_f64);
    let lev = s.leverage.unwrap_or(1.0);

    for (i, b) in bars.iter().enumerate() {
        sim.bar = i;
        // 0. this bar's spread; financing for positions held through a rollover
        let mut spread = sim.rng.range(s.spread, s.spread_max);
        for (tz, w) in &windows {
            let l = local(b.utc(), tz);
            let m = (l.rem_euclid(86_400) / 60) as u32;
            let inside = if w.start <= w.end { m >= w.start && m < w.end } else { m >= w.start || m < w.end };
            if inside && weekday(l) < 5 {
                spread *= w.mult;
            }
        }
        sim.h = spread / 2.0;
        if swapping && i > 0 && !sim.lots.is_empty() {
            let nights = rollovers(bars[i - 1].utc(), b.utc(), &swap_tz, roll_min, triple);
            if nights > 0.0 {
                sim.swap(bars[i - 1].close, nights);
            }
        }
        // 1. market orders from the previous close fill at this open
        for (o, qty, sig) in std::mem::take(&mut queue) {
            sim.fx.sig = sig;
            sim.market(&o, qty, b.open, b.time, i);
        }
        // 2. resting orders along the intrabar path (lower-timeframe bars inside this one, if given)
        let off = s.magnifier_offset;
        let end = bars.get(i + 1).map_or(b.utc() + bar_secs as i64, |n| n.utc()) + off;
        while lj < ltf.len() && ltf[lj].utc() < b.utc() + off {
            lj += 1;
        }
        let from = lj;
        while lj < ltf.len() && ltf[lj].utc() < end {
            lj += 1;
        }
        let mut sub = &ltf[from..lj];
        if !sub.is_empty() && !rebuilds(b, sub) {
            unmatched_bars += 1;
            sub = &[];
        }
        magnified_bars += !sub.is_empty() as usize;
        sim.walk(b, sub);
        if let Some(lev) = s.leverage {
            sim.margin_call(b, lev);
        }
        sim.cleanup();

        // 3. mark to market; drawdown uses the worst intrabar price
        let eq = sim.cash + sim.upnl(b.close);
        let worst = sim.cash + sim.upnl(if sim.dir() > 0.0 { b.low } else { b.high });
        let dd = peak - worst.min(eq);
        max_dd = max_dd.max(dd);
        max_dd_pct = max_dd_pct.max(dd / peak * 100.0);
        peak = peak.max(eq);
        equity.push((b.time, eq));

        // 4. the strategy decides on the close; order size is fixed now, from this close (as TradingView does)
        strat.on_bar(i, bars, &sim.ctx(eq, b.close), &mut orders)?;
        let blocked = !s.sessions.is_empty() && bar_secs < 86_400.0 && {
            let t = bars.get(i + 1).map_or(b.utc() + bar_secs as i64, |n| n.utc());
            !s.sessions.iter().any(|x| x == crate::features::session(t))
        };
        for o in orders.drain(..) {
            if blocked && matches!(o, Order::Entry { .. }) {
                continue;
            }
            let qty = match &o {
                Order::Entry { qty: Some(q), .. } | Order::Raw { qty: Some(q), .. } => *q,
                Order::Entry { .. } | Order::Raw { .. } => match s.qty_type {
                    QtyType::PercentOfEquity => eq * s.qty / 100.0 / (b.close * s.pointvalue) * lev,
                    QtyType::Fixed => s.qty,
                    QtyType::Cash => s.qty / (b.close * s.pointvalue) * lev,
                },
                _ => 0.0,
            };
            // buying power: a broker trims an entry to what free margin can carry (equity * leverage notional)
            let qty = match (&o, s.leverage) {
                (Order::Entry { dir, .. } | Order::Raw { dir, .. }, Some(l)) => {
                    let held = if sim.dir() == *dir { sim.lots.iter().map(|x| x.qty).sum() } else { 0.0 };
                    let room = eq * l / (b.close * s.pointvalue) - held;
                    // whole-contract orders stay whole
                    if qty > room { if qty.fract() == 0.0 { room.floor() } else { room } } else { qty }
                }
                _ => qty,
            };
            if matches!(o, Order::Entry { .. } | Order::Raw { .. }) && !(qty > 0.0 && qty.is_finite()) {
                continue; // e.g. qty rounded to 0, or equity wiped out
            }
            sim.place(o, qty, &mut queue, b.close, b.time);
        }
        if s.process_orders_on_close {
            for (o, qty, sig) in std::mem::take(&mut queue) {
                sim.fx.sig = sig;
                sim.market(&o, qty, b.close, b.time, i + 1);
            }
        }
        sim.cleanup();
        sim.brackets();
        equity.last_mut().unwrap().1 = sim.cash + sim.upnl(b.close);
    }

    let closed = sim.trades.len();
    let last = bars[bars.len() - 1];
    let mut trades = sim.trades;
    let mut open_pnl = 0.0;
    let h = sim.h;
    for l in sim.lots {
        let pnl = l.dir * (last.close - l.dir * h - l.price) * l.qty * s.pointvalue - l.comm - l.swap;
        open_pnl += pnl;
        let (mfe, mae) = excursions(&l);
        trades.push(Trade {
            id: trades.len() + 1,
            entry_bar: l.bar,
            exit_bar: bars.len() - 1,
            direction: if l.dir > 0.0 { "Long" } else { "Short" },
            entry_signal: l.id,
            exit_signal: String::new(),
            entry_time: l.time,
            exit_time: last.time,
            entry_price: l.price,
            exit_price: last.close,
            qty: l.qty,
            pnl,
            pnl_pct: pnl / (l.price * l.qty * s.pointvalue) * 100.0,
            commission: l.comm,
            exit_reason: "Open",
            signal_bar: l.sig,
            mfe,
            mae,
            init_stop: l.stop,
            init_target: l.target,
            costs: l.cost_u * l.qty * s.pointvalue,
            swap: l.swap,
            ambiguous: false,
            magnified: false,
        });
    }
    let metrics = metrics(&trades[..closed], &equity, s, max_dd, max_dd_pct, open_pnl);
    Ok(Report { metrics, trades, equity, costs: sim.costs, magnified_bars, unmatched_bars })
}

fn metrics(closed: &[Trade], equity: &[(i64, f64)], s: &Settings, max_dd: f64, max_dd_pct: f64, open_pnl: f64) -> Metrics {
    let n = closed.len();
    let net: f64 = closed.iter().map(|t| t.pnl).sum();
    let gross_profit: f64 = closed.iter().filter(|t| t.pnl > 0.0).map(|t| t.pnl).sum();
    let gross_loss: f64 = -closed.iter().filter(|t| t.pnl < 0.0).map(|t| t.pnl).sum::<f64>();
    let wins = closed.iter().filter(|t| t.pnl > 0.0).count();
    Metrics {
        net_pnl: net,
        total_return_pct: net / s.initial_capital * 100.0,
        win_rate_pct: if n > 0 { wins as f64 / n as f64 * 100.0 } else { 0.0 },
        profit_factor: (gross_loss > 0.0).then(|| gross_profit / gross_loss),
        max_drawdown: max_dd,
        max_drawdown_pct: max_dd_pct,
        sharpe: sharpe(equity, s.initial_capital),
        total_trades: n,
        winning_trades: wins,
        losing_trades: closed.iter().filter(|t| t.pnl < 0.0).count(),
        avg_trade: if n > 0 { net / n as f64 } else { 0.0 },
        largest_win: closed.iter().map(|t| t.pnl).fold(0.0, f64::max),
        largest_loss: closed.iter().map(|t| t.pnl).fold(0.0, f64::min),
        commission_paid: closed.iter().map(|t| t.commission).sum(),
        open_pnl,
    }
}

/// TradingView's definition: (mean monthly return - 2%/12) / stdev of monthly returns. Not annualized.
fn sharpe(equity: &[(i64, f64)], initial: f64) -> Option<f64> {
    let mut rets = vec![];
    let (mut prev, mut month_end, mut cur) = (initial, initial, None);
    for &(t, e) in equity {
        let m = month(t);
        if cur.is_some_and(|c| c != m) {
            rets.push(month_end / prev - 1.0);
            prev = month_end;
        }
        cur = Some(m);
        month_end = e;
    }
    if cur.is_some() {
        rets.push(month_end / prev - 1.0);
    }
    if rets.len() < 2 {
        return None;
    }
    let n = rets.len() as f64;
    let mean = rets.iter().sum::<f64>() / n;
    let sd = (rets.iter().map(|r| (r - mean).powi(2)).sum::<f64>() / (n - 1.0)).sqrt();
    (sd > 0.0).then(|| (mean - 0.02 / 12.0) / sd)
}

/// Unix seconds -> year * 12 + month (civil-from-days, H. Hinnant).
fn month(t: i64) -> i64 {
    let z = t.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + (m <= 2) as i64) * 12 + m
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Emits the given orders on the given bar indices.
    struct Script(Vec<(usize, Order)>);
    impl Strategy for Script {
        fn on_bar(&mut self, i: usize, _: &[Bar], _: &Ctx, orders: &mut Vec<Order>) -> Result<(), String> {
            orders.extend(self.0.iter().filter(|(k, _)| *k == i).map(|(_, o)| o.clone()));
            Ok(())
        }
    }
    fn bar(t: i64, o: f64, h: f64, l: f64, c: f64) -> Bar {
        Bar { time: t, open: o, high: h, low: l, close: c, ..Default::default() }
    }
    fn flat(t: i64, p: f64) -> Bar {
        bar(t, p, p, p, p)
    }
    fn settings() -> Settings {
        Settings {
            initial_capital: 10_000.0,
            qty_type: QtyType::Fixed,
            qty: 10.0,
            commission_pct: 0.0,
            slippage_ticks: 0.0,
            mintick: 0.01,
            stop_loss_pct: None,
            take_profit_pct: None,
            trailing_pct: None,
            process_orders_on_close: false,
            pyramiding: 1,
            pointvalue: 1.0,
            ..Default::default()
        }
    }
    fn entry(id: &str, dir: f64) -> Order {
        Order::Entry { id: id.into(), dir, qty: None, price: Price::default() }
    }
    fn priced(id: &str, dir: f64, limit: Option<f64>, stop: Option<f64>) -> Order {
        Order::Entry { id: id.into(), dir, qty: None, price: Price { limit, stop } }
    }
    fn exit(id: &str, from: &str, f: impl FnOnce(&mut ExitSpec)) -> Order {
        let mut x = ExitSpec { id: id.into(), from: Some(from.into()), ..Default::default() };
        f(&mut x);
        Order::Exit(x)
    }
    fn run_script(bars: &[Bar], s: &Settings, orders: Vec<(usize, Order)>) -> Report {
        run(bars, s, &mut Script(orders)).unwrap()
    }

    #[test]
    fn fills_next_open_and_gap_through_stop_fills_at_open() {
        let bars = [bar(0, 100., 101., 99., 100.), bar(1, 102., 103., 101., 102.), bar(2, 90., 91., 89., 90.)];
        let s = Settings { stop_loss_pct: Some(5.0), ..settings() }; // stop at 96.9
        let t = &run_script(&bars, &s, vec![(0, entry("L", 1.0))]).trades[0];
        assert_eq!((t.entry_price, t.entry_time), (102.0, 1)); // next bar's open, not the signal close
        assert_eq!((t.exit_price, t.exit_reason), (90.0, "SL")); // gapped below the stop -> open
        assert!((t.pnl - (-120.0)).abs() < 1e-9);
    }

    #[test]
    fn intrabar_path_decides_which_of_sl_tp_hits_first() {
        let s = Settings { stop_loss_pct: Some(2.0), take_profit_pct: Some(2.0), ..settings() };
        // Open 100: SL 98, TP 102. Both inside the bar's range.
        let high_first = [flat(0, 100.), bar(1, 100., 102.5, 96., 100.)];
        let low_first = [flat(0, 100.), bar(1, 100., 104., 97.5, 100.)];
        let equidistant = [flat(0, 100.), bar(1, 100., 103., 97., 100.)];
        let reason = |b: &[Bar]| run_script(b, &s, vec![(0, entry("L", 1.0))]).trades[0].exit_reason;
        assert_eq!(reason(&high_first), "TP"); // high nearer the open -> goes up first
        assert_eq!(reason(&low_first), "SL");
        assert_eq!(reason(&equidistant), "SL"); // tie -> low first
    }

    #[test]
    fn leverage_scales_size_and_margin_calls_at_stop_out() {
        // $10k, 100% equity at 1:50 -> 5000 units at 100. Stop-out (equity = 50% of margin) at 98.99.
        let s = Settings { qty_type: QtyType::PercentOfEquity, qty: 100.0, leverage: Some(50.0), ..settings() };
        let up = [flat(0, 100.), flat(1, 100.), flat(2, 101.)];
        let r = run_script(&up, &s, vec![(0, entry("L", 1.0))]);
        assert!((r.trades[0].qty - 5000.0).abs() < 1e-9);
        assert!((r.trades[0].pnl - 5000.0).abs() < 1e-6); // +1% move = +50% account
        let down = [flat(0, 100.), flat(1, 100.), bar(2, 100., 100., 98., 98.5)];
        let t = &run_script(&down, &s, vec![(0, entry("L", 1.0))]).trades[0];
        assert_eq!(t.exit_reason, "Margin call");
        assert!((t.exit_price - 490_000.0 / 4950.0).abs() < 1e-9);
        let gap = [flat(0, 100.), flat(1, 100.), flat(2, 97.)]; // gapped through -> fills at the open
        assert_eq!(run_script(&gap, &s, vec![(0, entry("L", 1.0))]).trades[0].exit_price, 97.0);
        // a script-sized order beyond buying power is trimmed: $10k at 1:10 at price 100 = 1000 units max
        let big = Order::Entry { id: "L".into(), dir: 1.0, qty: Some(5000.0), price: Price::default() };
        let s10 = Settings { leverage: Some(10.0), ..settings() };
        assert!((run_script(&up, &s10, vec![(0, big.clone())]).trades[0].qty - 1000.0).abs() < 1e-9);
        assert_eq!(run_script(&up, &settings(), vec![(0, big)]).trades[0].qty, 5000.0); // off = untouched
    }

    #[test]
    fn commission_slippage_and_reversal() {
        let s = Settings { commission_pct: 0.1, slippage_ticks: 2.0, ..settings() };
        let bars = [flat(0, 100.), flat(1, 100.), flat(2, 110.), flat(3, 110.)];
        let r = run_script(&bars, &s, vec![(0, entry("L", 1.0)), (1, entry("S", -1.0))]);
        let t = &r.trades[0];
        assert_eq!((t.entry_price, t.exit_price, t.exit_reason, t.exit_signal.as_str()), (100.02, 109.98, "Reverse", "S"));
        let comm = 10.0 * 100.02 * 0.001 + 10.0 * 109.98 * 0.001;
        assert!((t.pnl - (10.0 * (109.98 - 100.02) - comm)).abs() < 1e-9);
        assert_eq!((r.trades[1].direction, r.trades[1].entry_price, r.trades[1].exit_reason), ("Short", 109.98, "Open"));
        assert_eq!(r.metrics.total_trades, 1); // open trade excluded from stats
    }

    #[test]
    fn trailing_stops_percent_and_ticks() {
        let s = Settings { trailing_pct: Some(10.0), ..settings() };
        let bars = [flat(0, 100.), bar(1, 100., 120., 100., 118.), bar(2, 118., 118., 100., 100.)];
        let t = &run_script(&bars, &s, vec![(0, entry("L", 1.0))]).trades[0];
        assert_eq!(t.exit_reason, "Trail");
        assert!((t.exit_price - 108.0).abs() < 1e-9); // 10% below the 120 high
        // trail_points 500 ticks (5.00) activates at 105; trail_offset 200 ticks (2.00)
        let o = exit("X", "L", |x| (x.trail_points, x.trail_offset) = (Some(500.0), Some(200.0)));
        let bars = [flat(0, 100.), bar(1, 100., 104., 100., 104.), bar(2, 104., 110., 104., 109.), bar(3, 109., 109., 100., 100.)];
        let t = &run_script(&bars, &settings(), vec![(0, entry("L", 1.0)), (0, o)]).trades[0];
        assert_eq!((t.exit_reason, t.exit_signal.as_str()), ("Trail", "X"));
        assert!((t.exit_price - 108.0).abs() < 1e-9);
    }

    #[test]
    fn limit_stop_and_stop_limit_entries() {
        let s = Settings { slippage_ticks: 1.0, ..settings() };
        let bars = [flat(0, 100.), bar(1, 100., 101., 97., 98.), bar(2, 98., 106., 98., 105.), flat(3, 105.)];
        // buy limit 97.5: fills on bar 1 at the limit, no slippage
        let r = run_script(&bars, &s, vec![(0, priced("B", 1.0, Some(97.5), None))]);
        assert_eq!((r.trades[0].entry_price, r.trades[0].entry_time), (97.5, 1));
        // buy stop 103: fills on bar 2 at the stop + 1 tick
        let r = run_script(&bars, &s, vec![(0, priced("B", 1.0, None, Some(103.0)))]);
        assert_eq!((r.trades[0].entry_price, r.trades[0].entry_time), (103.01, 2));
        // gap: sell stop 99 when bar 1 opens... at 100 (no gap), low 97 -> fills at 99 - slip
        let r = run_script(&bars, &s, vec![(0, priced("S", -1.0, None, Some(99.0)))]);
        assert!((r.trades[0].entry_price - 98.99).abs() < 1e-9);
        // stop-limit: stop 104 triggers on bar 2, limit 103 not reachable after (price never back below 103 that bar)
        let r = run_script(&bars, &s, vec![(0, priced("B", 1.0, Some(103.0), Some(104.0)))]);
        assert!(r.trades.is_empty());
        // a stop entry then its take-profit, both inside the same bar
        let tp = exit("TP", "B", |x| x.limit = Some(105.5));
        let r = run_script(&bars, &settings(), vec![(0, priced("B", 1.0, None, Some(103.0))), (0, tp)]);
        assert_eq!((r.trades[0].entry_price, r.trades[0].exit_price, r.trades[0].exit_time), (103.0, 105.5, 2));
        // cancel before it fills
        let r = run_script(&bars, &s, vec![(0, priced("B", 1.0, Some(90.0), None)), (1, Order::Cancel(Some("B".into())))]);
        assert!(r.trades.is_empty());
    }

    #[test]
    fn pyramiding_fifo_and_partial_exits() {
        let s = Settings { pyramiding: 2, ..settings() };
        let bars: Vec<Bar> = (0..8).map(|k| flat(k, 100.0 + k as f64)).collect();
        let r = run_script(
            &bars,
            &s,
            vec![(0, entry("A", 1.0)), (1, entry("B", 1.0)), (2, entry("C", 1.0)), (3, Order::Close { id: None, qty: Some(15.0), qty_pct: None, immediately: false })],
        );
        // C is rejected (pyramiding 2); closing 15 takes all of A then half of B (FIFO)
        let closed: Vec<_> = r.trades.iter().map(|t| (t.entry_signal.as_str(), t.qty, t.exit_reason)).collect();
        assert_eq!(closed, vec![("A", 10.0, "Signal"), ("B", 5.0, "Signal"), ("B", 5.0, "Open")]);

        // two partial take-profits on one entry
        let bars = [flat(0, 100.), bar(1, 100., 103., 100., 103.), bar(2, 103., 106., 103., 106.), flat(3, 106.)];
        let tp1 = exit("TP1", "L", |x| (x.limit, x.qty_pct) = (Some(102.0), Some(50.0)));
        let tp2 = exit("TP2", "L", |x| x.limit = Some(105.0));
        let r = run_script(&bars, &settings(), vec![(0, entry("L", 1.0)), (0, tp1), (0, tp2)]);
        let got: Vec<_> = r.trades.iter().map(|t| (t.exit_signal.as_str(), t.qty, t.exit_price)).collect();
        assert_eq!(got, vec![("TP1", 5.0, 102.0), ("TP2", 5.0, 105.0)]);

        // the second exit (no qty) only gets what the first one leaves, even when it fills first
        let bars = [flat(0, 100.), bar(1, 100., 100., 94., 94.), flat(2, 94.)];
        let tp1 = exit("TP1", "L", |x| (x.limit, x.qty_pct) = (Some(110.0), Some(50.0)));
        let sl2 = exit("SL2", "L", |x| x.stop = Some(95.0));
        let r = run_script(&bars, &settings(), vec![(0, entry("L", 1.0)), (0, tp1), (0, sl2)]);
        let got: Vec<_> = r.trades.iter().map(|t| (t.exit_signal.as_str(), t.qty, t.exit_reason)).collect();
        assert_eq!(got, vec![("SL2", 5.0, "SL"), ("", 5.0, "Open")]);
    }

    #[test]
    fn raw_orders_net_and_exits_follow_their_entry() {
        let bars: Vec<Bar> = (0..6).map(|k| flat(k, 100.0)).collect();
        let raw = |dir: f64, q: f64| Order::Raw { id: "O".into(), dir, qty: Some(q), price: Price::default() };
        let r = run_script(&bars, &settings(), vec![(0, raw(1.0, 10.0)), (1, raw(-1.0, 4.0))]);
        assert_eq!((r.trades[0].qty, r.trades[1].qty, r.trades[1].exit_reason), (4.0, 6.0, "Open"));
        // an exit placed before its entry waits for it; one for a closed entry is dropped
        let r = run_script(&bars, &settings(), vec![(0, exit("X", "L", |x| x.stop = Some(101.0))), (2, entry("L", 1.0))]);
        assert_eq!((r.trades[0].exit_reason, r.trades[0].entry_time, r.trades[0].exit_time), ("SL", 3, 3));
    }

    #[test]
    fn point_value_scales_pnl_commission_and_sizing() {
        let s = Settings { pointvalue: 2.0, commission_pct: 0.1, qty_type: QtyType::PercentOfEquity, qty: 50.0, ..settings() };
        let bars = [flat(0, 100.), flat(1, 100.), flat(2, 110.), flat(3, 110.)];
        let close = Order::Close { id: None, qty: None, qty_pct: None, immediately: false };
        let t = &run_script(&bars, &s, vec![(0, entry("L", 1.0)), (1, close)]).trades[0];
        assert!((t.qty - 25.0).abs() < 1e-9); // 50% of 10,000 / (100 * 2)
        let comm = 0.001 * 25.0 * 2.0 * (100.0 + 110.0);
        assert!((t.pnl - (10.0 * 25.0 * 2.0 - comm)).abs() < 1e-9);
        assert_eq!((t.entry_bar, t.exit_bar), (1, 2));
    }

    #[test]
    fn same_side_entry_is_ignored_and_metrics_add_up() {
        let bars: Vec<Bar> = (0..6).map(|k| flat(k * 86_400 * 40, 100. + k as f64)).collect();
        let close = Order::Close { id: None, qty: None, qty_pct: None, immediately: false };
        let r = run_script(&bars, &settings(), vec![(0, entry("L", 1.0)), (1, entry("L", 1.0)), (3, close)]);
        assert_eq!(r.metrics.total_trades, 1);
        assert_eq!((r.trades[0].entry_price, r.trades[0].exit_price), (101.0, 104.0));
        assert!((r.metrics.net_pnl - 30.0).abs() < 1e-9);
        assert_eq!(r.metrics.win_rate_pct, 100.0);
        assert!(r.metrics.sharpe.is_some());
    }

    #[test]
    fn spread_fills_at_bid_ask_and_triggers_on_the_executing_side() {
        let s = Settings { spread: 0.2, ..settings() };
        // bar 1's low 99.12 keeps the bid (mid - 0.1) above the 99 stop; bar 2's 99.09 doesn't
        let bars = [flat(0, 100.), bar(1, 100., 100., 99.12, 99.5), bar(2, 99.5, 99.5, 99.09, 99.3), flat(3, 99.)];
        let r = run_script(&bars, &s, vec![(0, entry("L", 1.0)), (0, exit("X", "L", |x| x.stop = Some(99.0)))]);
        let t = &r.trades[0];
        assert_eq!(t.entry_price, 100.1); // the ask
        assert_eq!((t.exit_time, t.exit_price), (2, 99.0));
        assert!((t.costs - 2.0).abs() < 1e-9 && (r.costs.spread - 2.0).abs() < 1e-9); // 10 units x 0.1 x 2 fills
        assert_eq!(t.init_stop, Some(99.0));
        // spread windows multiply it inside the window (00:00-00:01 UTC here -> bar 0 only)
        let w = SpreadWindow { start: 0, end: 1, mult: 5.0, tz: "UTC".into() };
        let s = Settings { spread: 0.2, spread_windows: vec![w], process_orders_on_close: true, ..settings() };
        let r = run_script(&bars, &s, vec![(0, entry("L", 1.0))]);
        assert!((r.trades[0].entry_price - 100.5).abs() < 1e-9);
    }

    #[test]
    fn swap_is_charged_per_rollover_and_triple_on_wednesday() {
        let mon = 1_705_320_000; // 2024-01-15 12:00 UTC, a Monday; rollover 17:00 New York = 22:00 UTC
        let bars: Vec<Bar> = (0..5).map(|k| flat(mon + k * 86_400, 100.0)).collect();
        let s = Settings { swap_long_pct: 365.0, ..settings() }; // 1% of notional per night
        let close = Order::Close { id: None, qty: None, qty_pct: None, immediately: false };
        let r = run_script(&bars, &s, vec![(0, entry("L", 1.0)), (3, close)]);
        // held Tue 12:00 -> Fri 12:00: Tue night 1 + Wed night 3 + Thu night 1 = 5 x $10
        let t = &r.trades[0];
        assert!((t.swap - 50.0).abs() < 1e-9 && (t.pnl + 50.0).abs() < 1e-9, "{t:?}");
        assert!((r.costs.swap - 50.0).abs() < 1e-9);
    }

    #[test]
    fn delay_moves_market_fills_along_the_path_and_excursions_are_tracked() {
        // path 100 -> 99 -> 104 -> 103 (length 7): halfway = 101.5
        let b = bar(60, 100., 104., 99., 103.);
        assert!((path_price(&b, 0.5) - 101.5).abs() < 1e-12);
        let bars = [flat(0, 100.), b, flat(120, 103.), flat(180, 103.)];
        let close = Order::Close { id: None, qty: None, qty_pct: None, immediately: false };
        let s = Settings { delay_ms: 30_000.0, bar_seconds: 60.0, ..settings() };
        let t = &run_script(&bars, &s, vec![(0, entry("L", 1.0)), (1, close.clone())]).trades[0];
        assert!((t.entry_price - 101.5).abs() < 1e-12);
        // no delay: entry 100, low 99, high 104 -> MFE 4, MAE 1
        let t = &run_script(&bars, &settings(), vec![(0, entry("L", 1.0)), (1, close)]).trades[0];
        assert_eq!((t.mfe, t.mae, t.signal_bar), (4.0, 1.0, 0));
    }

    #[test]
    fn session_filter_blocks_entries_outside_the_chosen_sessions() {
        let t0 = 1_705_276_800; // 2024-01-15 00:00 UTC (winter: London = UTC)
        let bars: Vec<Bar> = (0..24).map(|k| flat(t0 + k * 3600, 100.0)).collect();
        let s = Settings { sessions: vec!["London".into()], ..settings() };
        // A would fill at 03:00 (Asia), B at 10:00 (London)
        let r = run_script(&bars, &s, vec![(2, entry("A", 1.0)), (9, entry("B", 1.0))]);
        assert_eq!(r.trades.iter().map(|t| t.entry_signal.as_str()).collect::<Vec<_>>(), vec!["B"]);
    }

    #[test]
    fn bar_magnifier_decides_which_of_stop_and_target_came_first() {
        // 1h bar: open 100, high 103, low 97. Assumed path goes to the nearer extreme... both are 3 away,
        // so the tie rule says low first -> SL. The 15-minute bars show the high came first -> TP.
        let s = Settings { stop_loss_pct: Some(2.0), take_profit_pct: Some(2.0), ..settings() };
        let bars = [flat(0, 100.), bar(3600, 100., 103., 97., 100.), flat(7200, 100.)];
        let sub = [bar(3600, 100., 103., 100., 102.5), bar(4500, 102.5, 102.5, 99., 99.5), bar(5400, 99.5, 99.5, 97., 98.), bar(6300, 98., 100., 98., 100.)];
        let plain = run_script(&bars, &s, vec![(0, entry("L", 1.0))]);
        assert_eq!((plain.trades[0].exit_reason, plain.trades[0].ambiguous, plain.trades[0].magnified), ("SL", true, false));
        let r = run_ltf(&bars, &sub, &s, &mut Script(vec![(0, entry("L", 1.0))])).unwrap();
        assert_eq!((r.trades[0].exit_reason, r.trades[0].exit_price, r.trades[0].magnified), ("TP", 102.0, true));
        assert_eq!(r.magnified_bars, 1);
        // lower-timeframe data that doesn't rebuild the bar is ignored
        let wrong = [bar(3600, 100., 101., 99., 100.)];
        let r = run_ltf(&bars, &wrong, &s, &mut Script(vec![(0, entry("L", 1.0))])).unwrap();
        assert_eq!((r.trades[0].exit_reason, r.magnified_bars, r.unmatched_bars), ("SL", 0, 1));
        // a gap between lower-timeframe bars fills at the gapped open, not at the level
        let sub = [bar(3600, 100., 100.5, 99.5, 100.), bar(4500, 97.5, 98., 97., 97.5)];
        let bars = [flat(0, 100.), bar(3600, 100., 100.5, 97., 97.5), flat(7200, 97.5)];
        let r = run_ltf(&bars, &sub, &s, &mut Script(vec![(0, entry("L", 1.0))])).unwrap();
        assert_eq!((r.trades[0].exit_reason, r.trades[0].exit_price), ("SL", 97.5));
    }

    #[test]
    fn month_buckets() {
        assert_eq!(month(0), 1970 * 12 + 1);
        assert_eq!(month(951_782_400), 2000 * 12 + 2); // 2000-02-29
    }
}
