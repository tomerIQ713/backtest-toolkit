//! Robustness analysis. Every study re-runs the full backtest (same engine, same fills) with changed
//! inputs, costs or data, in parallel:
//! - sweep: parameter grid -> metrics per cell, each split into in-sample / out-of-sample by time
//! - walk-forward: per fold, pick the best cell on the in-sample window, score it on the next unseen window
//! - costs: no costs vs configured vs stressed, plus spread and commission sensitivity
//! - Monte Carlo 2.0: trade order, return bootstrap, parameters, execution, data perturbation, combined
//! Trades belong to the window their entry falls in; indicators are warmed up on all prior data,
//! as they would be live.
use crate::engine::{Bar, Costs, Report, Settings, Trade};
use crate::rng::Rng;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

/// input id -> value
pub type Params = HashMap<usize, f64>;

pub trait Runner: Sync {
    /// Full backtest on `bars` with inputs overridden by `params`; `tweak` edits the settings after the
    /// script's own strategy() declaration is applied.
    fn run(&self, bars: &[Bar], params: &Params, tweak: &(dyn Fn(&mut Settings) + Sync)) -> Result<Report, String>;
    /// Settings as the plain backtest uses them (declaration applied).
    fn settings(&self) -> &Settings;
}

/// Runs `f(0..n)` on all cores; results in order.
pub fn par_map<R: Send>(n: usize, f: impl Fn(usize) -> R + Sync) -> Vec<R> {
    let threads = std::thread::available_parallelism().map_or(4, |c| c.get()).min(n).max(1);
    let next = AtomicUsize::new(0);
    let out: Vec<Mutex<Option<R>>> = (0..n).map(|_| Mutex::new(None)).collect();
    std::thread::scope(|sc| {
        for _ in 0..threads {
            // the Pine interpreter recurses; give workers room
            std::thread::Builder::new()
                .stack_size(32 << 20)
                .spawn_scoped(sc, || loop {
                    let k = next.fetch_add(1, Ordering::Relaxed);
                    if k >= n {
                        break;
                    }
                    let r = f(k);
                    *out[k].lock().unwrap() = Some(r);
                })
                .expect("spawn worker");
        }
    });
    out.into_iter().map(|m| m.into_inner().unwrap().expect("computed")).collect()
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Range {
    pub id: usize,
    pub from: f64,
    pub to: f64,
    #[serde(default)]
    pub step: Option<f64>,
}

impl Range {
    fn values(&self) -> Vec<f64> {
        let step = self.step.filter(|s| *s > 0.0).unwrap_or(1.0);
        let n = ((self.to - self.from) / step + 1e-9).floor().max(0.0) as usize;
        (0..=n.min(10_000)).map(|k| round9(self.from + k as f64 * step)).collect()
    }
}

fn round9(v: f64) -> f64 {
    (v * 1e9).round() / 1e9
}

#[derive(Deserialize, Clone, Copy, Debug, Default, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Objective {
    #[default]
    NetProfit,
    ProfitFactor,
    Sharpe,
    WinRate,
    ReturnOverDrawdown,
    Expectancy,
}

/// Metrics of a set of closed trades (a window of a run, or all of it).
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub trades: usize,
    pub net: f64,
    pub return_pct: f64,
    pub win_rate: f64,
    pub profit_factor: Option<f64>,
    /// closed-trade equity drawdown ($, % of peak); the full-run summary uses the engine's intrabar figures
    pub max_dd: f64,
    pub max_dd_pct: f64,
    pub expectancy: f64,
    pub sharpe: Option<f64>,
    /// mean R multiple: initial stop distance where the trade had one, else the window's average loss
    pub avg_r: Option<f64>,
}

impl Summary {
    pub fn of(trades: &[&Trade], capital: f64) -> Summary {
        let n = trades.len();
        let net: f64 = trades.iter().map(|t| t.pnl).sum();
        let gp: f64 = trades.iter().filter(|t| t.pnl > 0.0).map(|t| t.pnl).sum();
        let gl: f64 = -trades.iter().filter(|t| t.pnl < 0.0).map(|t| t.pnl).sum::<f64>();
        let (mut eq, mut peak, mut dd, mut dd_pct) = (capital, capital, 0.0_f64, 0.0_f64);
        let mut by_exit: Vec<&&Trade> = trades.iter().collect();
        by_exit.sort_by_key(|t| t.exit_time);
        for t in by_exit {
            eq += t.pnl;
            peak = peak.max(eq);
            dd = dd.max(peak - eq);
            dd_pct = dd_pct.max((peak - eq) / peak * 100.0);
        }
        Summary {
            trades: n,
            net,
            return_pct: net / capital * 100.0,
            win_rate: if n > 0 { trades.iter().filter(|t| t.pnl > 0.0).count() as f64 / n as f64 * 100.0 } else { 0.0 },
            profit_factor: (gl > 0.0).then(|| gp / gl),
            max_dd: dd,
            max_dd_pct: dd_pct,
            expectancy: if n > 0 { net / n as f64 } else { 0.0 },
            sharpe: None,
            avg_r: mean_r(trades),
        }
    }
    pub fn of_report(r: &Report, capital: f64) -> Summary {
        let closed: Vec<&Trade> = r.trades.iter().filter(|t| t.exit_reason != "Open").collect();
        let m = &r.metrics;
        Summary { max_dd: m.max_drawdown, max_dd_pct: m.max_drawdown_pct, sharpe: m.sharpe, ..Summary::of(&closed, capital) }
    }
    pub fn score(&self, o: Objective) -> f64 {
        match o {
            Objective::NetProfit => self.net,
            Objective::ProfitFactor => self.profit_factor.unwrap_or(if self.net > 0.0 { 1e9 } else { 0.0 }),
            Objective::Sharpe => self.sharpe.unwrap_or(f64::NEG_INFINITY),
            Objective::WinRate => self.win_rate,
            Objective::ReturnOverDrawdown => {
                if self.max_dd > 0.0 {
                    self.net / self.max_dd
                } else if self.net > 0.0 {
                    1e9
                } else {
                    self.net
                }
            }
            Objective::Expectancy => self.expectancy,
        }
    }
}

fn closed_in(r: &Report, from: i64, to: i64) -> Vec<&Trade> {
    r.trades.iter().filter(|t| t.exit_reason != "Open" && t.entry_time >= from && t.entry_time < to).collect()
}

fn grid(ranges: &[Range]) -> Result<Vec<Vec<f64>>, String> {
    let axes: Vec<Vec<f64>> = ranges.iter().map(Range::values).collect();
    let total: usize = axes.iter().map(|a| a.len().max(1)).product();
    if ranges.is_empty() {
        return Err("choose at least one input to vary".into());
    }
    if total > 5_000 {
        return Err(format!("{total} combinations is too many (max 5,000): widen the steps or narrow the ranges"));
    }
    let mut out = vec![vec![]];
    for a in &axes {
        out = out.into_iter().flat_map(|p| a.iter().map(move |v| [p.clone(), vec![*v]].concat())).collect();
    }
    Ok(out)
}

fn params_of(ranges: &[Range], values: &[f64]) -> Params {
    ranges.iter().zip(values).map(|(r, v)| (r.id, *v)).collect()
}

const KEEP: fn(&mut Settings) = |_| {};

// ---------------------------------------------------------------- sweep

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cell {
    pub values: Vec<f64>,
    pub full: Summary,
    pub is: Summary,
    pub oos: Summary,
    pub error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepOut {
    pub ids: Vec<usize>,
    pub axes: Vec<Vec<f64>>,
    pub cells: Vec<Cell>,
    /// first bar time of the out-of-sample part
    pub split_time: i64,
}

pub fn sweep(r: &dyn Runner, bars: &[Bar], ranges: &[Range], split: f64) -> Result<SweepOut, String> {
    let combos = grid(ranges)?;
    let cap = r.settings().initial_capital;
    let split_time = bars[((bars.len() as f64 * split.clamp(0.05, 1.0)) as usize).min(bars.len() - 1)].time;
    let cells = par_map(combos.len(), |k| {
        let values = combos[k].clone();
        match r.run(bars, &params_of(ranges, &values), &KEEP) {
            Ok(rep) => Cell {
                full: Summary::of_report(&rep, cap),
                is: Summary::of(&closed_in(&rep, i64::MIN, split_time), cap),
                oos: Summary::of(&closed_in(&rep, split_time, i64::MAX), cap),
                values,
                error: None,
            },
            Err(e) => Cell { values, full: Summary::default(), is: Summary::default(), oos: Summary::default(), error: Some(e) },
        }
    });
    Ok(SweepOut { ids: ranges.iter().map(|r| r.id).collect(), axes: ranges.iter().map(Range::values).collect(), cells, split_time })
}

// ---------------------------------------------------------------- walk-forward

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fold {
    pub is_start: i64,
    pub oos_start: i64,
    pub oos_end: i64,
    /// None when no cell had enough in-sample trades
    pub best: Option<Vec<f64>>,
    pub is: Summary,
    pub oos: Summary,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalkForwardOut {
    pub ids: Vec<usize>,
    pub folds: Vec<Fold>,
    /// all out-of-sample trades stitched together
    pub oos: Summary,
    /// (exit time, equity) of the stitched out-of-sample trades
    pub oos_equity: Vec<(i64, f64)>,
    /// out-of-sample profit per day / in-sample profit per day (1 = no decay)
    pub efficiency: Option<f64>,
    pub combos: usize,
}

pub fn walk_forward(r: &dyn Runner, bars: &[Bar], ranges: &[Range], folds: usize, is_ratio: f64, anchored: bool, objective: Objective, min_trades: usize) -> Result<WalkForwardOut, String> {
    let combos = grid(ranges)?;
    let folds = folds.clamp(1, 50);
    let cap = r.settings().initial_capital;
    let n = bars.len();
    let oos_len = (n as f64 / (is_ratio.max(0.1) + folds as f64)).floor() as usize;
    let is_len = n - oos_len * folds;
    if oos_len < 2 || is_len < 2 {
        return Err("not enough bars for that many folds".into());
    }
    let runs: Vec<Result<Report, String>> = par_map(combos.len(), |k| r.run(bars, &params_of(ranges, &combos[k]), &KEEP));
    let t = |k: usize| if k >= n { i64::MAX } else { bars[k].time };
    let days = |a: usize, b: usize| ((t(b.min(n - 1)) - t(a)) as f64 / 86_400.0).max(1.0);
    let (mut out, mut stitched, mut is_rate, mut oos_rate) = (vec![], vec![], 0.0, 0.0);
    for f in 0..folds {
        let (is_a, oos_a) = (if anchored { 0 } else { f * oos_len }, is_len + f * oos_len);
        let oos_b = if f + 1 == folds { n } else { oos_a + oos_len };
        let best = runs
            .iter()
            .enumerate()
            .filter_map(|(k, rep)| rep.as_ref().ok().map(|rep| (k, Summary::of(&closed_in(rep, t(is_a), t(oos_a)), cap))))
            .filter(|(_, s)| s.trades >= min_trades)
            .max_by(|a, b| a.1.score(objective).total_cmp(&b.1.score(objective)));
        let fold = match best {
            Some((k, is)) => {
                let rep = runs[k].as_ref().unwrap();
                let oos_trades = closed_in(rep, t(oos_a), t(oos_b));
                is_rate += is.net / days(is_a, oos_a);
                oos_rate += Summary::of(&oos_trades, cap).net / days(oos_a, oos_b);
                stitched.extend(oos_trades.iter().map(|t| (*t).clone()));
                Fold { is_start: t(is_a), oos_start: t(oos_a), oos_end: bars[oos_b - 1].time, best: Some(combos[k].clone()), is, oos: Summary::of(&oos_trades, cap) }
            }
            None => Fold { is_start: t(is_a), oos_start: t(oos_a), oos_end: bars[oos_b - 1].time, best: None, is: Summary::default(), oos: Summary::default() },
        };
        out.push(fold);
    }
    let refs: Vec<&Trade> = stitched.iter().collect();
    let mut eq = cap;
    let mut oos_equity = vec![];
    let mut sorted = refs.clone();
    sorted.sort_by_key(|t| t.exit_time);
    for t in sorted {
        eq += t.pnl;
        oos_equity.push((t.exit_time, eq));
    }
    Ok(WalkForwardOut {
        ids: ranges.iter().map(|r| r.id).collect(),
        folds: out,
        oos: Summary::of(&refs, cap),
        oos_equity,
        efficiency: (is_rate > 0.0).then(|| oos_rate / is_rate),
        combos: combos.len(),
    })
}

// ---------------------------------------------------------------- costs

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Stress {
    pub spread_mult: f64,
    pub slippage_mult: f64,
    pub commission_mult: f64,
    pub delay_ms: f64,
    pub swap_mult: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scenario {
    pub name: &'static str,
    pub summary: Summary,
    pub avg_r: Option<f64>,
    pub costs: Costs,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepPoint {
    pub x: f64,
    pub net: f64,
    pub expectancy: f64,
    pub profit_factor: Option<f64>,
    pub trades: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CostsOut {
    pub scenarios: Vec<Scenario>,
    pub spread: Vec<SweepPoint>,
    pub commission: Vec<SweepPoint>,
    /// spread (price units) at which net profit crosses zero, if inside the swept range
    pub breakeven_spread: Option<f64>,
    pub breakeven_commission: Option<f64>,
}

/// Mean R over closed trades (stop-based R where the trade had a stop, else units of the average loss).
pub fn avg_r(trades: &[Trade], _pointvalue: f64) -> Option<f64> {
    mean_r(&trades.iter().filter(|t| t.exit_reason != "Open").collect::<Vec<_>>())
}

/// R of a trade from its % P&L (P&L per unit of price moved = pnl_pct x entry), so no point value is needed.
fn mean_r(closed: &[&Trade]) -> Option<f64> {
    let losses: Vec<f64> = closed.iter().filter(|t| t.pnl < 0.0).map(|t| -t.pnl).collect();
    let avg_loss = losses.iter().sum::<f64>() / losses.len().max(1) as f64;
    let rs: Vec<f64> = closed
        .iter()
        .filter_map(|t| match t.init_stop.map(|s| (t.entry_price - s).abs()).filter(|d| *d > 0.0) {
            Some(d) => Some(t.pnl_pct / 100.0 * t.entry_price / d),
            None => (avg_loss > 0.0).then(|| t.pnl / avg_loss),
        })
        .collect();
    (!rs.is_empty()).then(|| rs.iter().sum::<f64>() / rs.len() as f64)
}

fn breakeven(points: &[SweepPoint]) -> Option<f64> {
    points.windows(2).find(|w| w[0].net > 0.0 && w[1].net <= 0.0).map(|w| w[0].x + (w[1].x - w[0].x) * w[0].net / (w[0].net - w[1].net))
}

pub fn costs(r: &dyn Runner, bars: &[Bar], stress: &Stress, spreads: &[f64], commissions: &[f64]) -> Result<CostsOut, String> {
    let base = r.settings().clone();
    let cap = base.initial_capital;
    let none = |s: &mut Settings| {
        (s.commission_pct, s.slippage_ticks, s.slippage_max, s.spread, s.spread_max, s.delay_ms, s.delay_max_ms, s.price_noise_ticks, s.swap_long_pct, s.swap_short_pct) =
            (0.0, 0.0, None, 0.0, None, 0.0, None, 0.0, 0.0, 0.0);
        s.spread_windows.clear();
    };
    let st = stress.clone();
    let stressed = move |s: &mut Settings| {
        s.spread *= st.spread_mult;
        s.spread_max = s.spread_max.map(|m| m * st.spread_mult);
        s.slippage_ticks *= st.slippage_mult;
        s.slippage_max = s.slippage_max.map(|m| m * st.slippage_mult);
        s.commission_pct *= st.commission_mult;
        s.delay_ms = s.delay_ms.max(st.delay_ms);
        s.delay_max_ms = s.delay_max_ms.map(|m| m.max(st.delay_ms));
        s.swap_long_pct *= st.swap_mult;
        s.swap_short_pct *= st.swap_mult;
    };
    type Tweak = Box<dyn Fn(&mut Settings) + Sync>;
    let mut jobs: Vec<(u8, f64, Tweak)> = vec![(0, 0.0, Box::new(none)), (1, 0.0, Box::new(KEEP)), (2, 0.0, Box::new(stressed))];
    for &x in spreads {
        jobs.push((3, x, Box::new(move |s: &mut Settings| (s.spread, s.spread_max) = (x, None))));
    }
    for &x in commissions {
        jobs.push((4, x, Box::new(move |s: &mut Settings| s.commission_pct = x)));
    }
    let runs = par_map(jobs.len(), |k| r.run(bars, &Params::new(), &*jobs[k].2));
    let mut out = CostsOut { scenarios: vec![], spread: vec![], commission: vec![], breakeven_spread: None, breakeven_commission: None };
    for ((kind, x, _), rep) in jobs.iter().zip(runs) {
        let rep = rep?;
        let sum = Summary::of_report(&rep, cap);
        match kind {
            0..=2 => out.scenarios.push(Scenario {
                name: ["No costs", "Your costs", "Stressed costs"][*kind as usize],
                avg_r: avg_r(&rep.trades, base.pointvalue),
                summary: sum,
                costs: rep.costs,
            }),
            _ => {
                let p = SweepPoint { x: *x, net: sum.net, expectancy: sum.expectancy, profit_factor: sum.profit_factor, trades: sum.trades };
                if *kind == 3 { out.spread.push(p) } else { out.commission.push(p) }
            }
        }
    }
    out.breakeven_spread = breakeven(&out.spread);
    out.breakeven_commission = breakeven(&out.commission);
    Ok(out)
}

// ---------------------------------------------------------------- Monte Carlo 2.0

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum McMode {
    TradeOrder,
    Bootstrap,
    Parameter,
    Execution,
    Data,
    Combined,
}

/// Per-fill execution ranges; `commission` is drawn once per run.
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExecRanges {
    pub spread: (f64, f64),
    pub slippage_ticks: (f64, f64),
    pub delay_ms: (f64, f64),
    pub commission_pct: (f64, f64),
    pub price_noise_ticks: f64,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct McRequest {
    pub mode: McMode,
    pub iterations: usize,
    #[serde(default)]
    pub seed: u64,
    /// ruin = equity falling to (100 - ruin_pct)% of the starting capital
    #[serde(default = "fifty")]
    pub ruin_pct: f64,
    #[serde(default)]
    pub price_noise_ticks: f64,
    #[serde(default)]
    pub slippage_ticks: f64,
    #[serde(default)]
    pub params: Vec<Range>,
    #[serde(default)]
    pub exec: ExecRanges,
    /// data perturbation σ as % of the average bar range
    #[serde(default)]
    pub data_noise_pct: f64,
}

fn fifty() -> f64 {
    50.0
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McOut {
    pub mode: McMode,
    pub iterations: usize,
    pub failed: usize,
    pub initial_capital: f64,
    pub final_equity: Dist,
    pub net_pnl: Dist,
    pub max_drawdown_pct: Dist,
    pub trades: Dist,
    pub prob_profit: f64,
    pub prob_ruin: f64,
    pub ruin_pct: f64,
    pub baseline_net_pnl: f64,
    pub baseline_max_drawdown_pct: f64,
    /// "trade": x = trade number; "time": x = bar time
    pub band_axis: &'static str,
    pub bands: Vec<(i64, [f64; 5])>,
    /// drawdown basis: closed-trade equity (reshuffles) or the engine's intrabar equity (re-runs)
    pub dd_basis: &'static str,
}

/// Bars with independent Gaussian noise on O/H/L/C (σ in price), kept self-consistent and on the tick grid.
pub fn perturb(bars: &[Bar], sigma: f64, tick: f64, rng: &mut Rng) -> Vec<Bar> {
    let snap = |v: f64| (v / tick).round() * tick;
    bars.iter()
        .map(|b| {
            let [o, h, l, c] = [b.open, b.high, b.low, b.close].map(|v| snap(v + sigma * rng.gauss()));
            Bar { open: o, close: c, high: h.max(o).max(c).max(l), low: l.min(o).min(c).min(h), ..*b }
        })
        .collect()
}

/// Closed-trade equity at each trade's entry: the base % of equity sizing used, for compounding.
fn entry_basis(trades: &[&Trade], cap: f64) -> Vec<f64> {
    let mut exits: Vec<(i64, f64)> = trades.iter().map(|t| (t.exit_time, t.pnl)).collect();
    exits.sort_by_key(|e| e.0);
    let mut prefix = vec![0.0];
    for e in &exits {
        prefix.push(prefix.last().unwrap() + e.1);
    }
    trades.iter().map(|t| cap + prefix[exits.partition_point(|e| e.0 <= t.entry_time)]).collect()
}

struct Path {
    net: f64,
    dd_pct: f64,
    min_equity: f64,
    trades: usize,
    marks: Vec<f64>,
}

/// Closed-trade equity path of `pnls` in order (`rets`: returns for compounding).
fn trade_path(cap: f64, pnls: &[f64], rets: Option<&[f64]>, marks: &[usize]) -> Path {
    let (mut eq, mut peak, mut dd, mut low) = (cap, cap, 0.0_f64, cap);
    let mut path = Vec::with_capacity(pnls.len());
    for (k, p) in pnls.iter().enumerate() {
        eq = match rets {
            Some(r) => eq * (1.0 + r[k]),
            None => eq + p,
        };
        peak = peak.max(eq);
        dd = dd.max((peak - eq) / peak * 100.0);
        low = low.min(eq);
        path.push(eq);
    }
    let marks = marks.iter().map(|&m| if m == 0 { cap } else { path.get(m - 1).or(path.last()).copied().unwrap_or(cap) }).collect();
    Path { net: eq - cap, dd_pct: dd, min_equity: low, trades: pnls.len(), marks }
}

pub fn monte_carlo(r: &dyn Runner, bars: &[Bar], base: &Report, req: &McRequest) -> Result<McOut, String> {
    let s = r.settings();
    let cap = s.initial_capital;
    let iterations = req.iterations.clamp(1, 100_000);
    let closed: Vec<&Trade> = base.trades.iter().filter(|t| t.exit_reason != "Open").collect();
    let compounding = s.qty_type == crate::engine::QtyType::PercentOfEquity;
    let rerun = !matches!(req.mode, McMode::TradeOrder | McMode::Bootstrap);
    if !rerun && closed.len() < 2 {
        return Err("need at least 2 closed trades".into());
    }
    if rerun && iterations > 20_000 {
        return Err("re-run modes are limited to 20,000 iterations".into());
    }
    let n = closed.len();
    let basis = entry_basis(&closed, cap);
    let trade_marks = |len: usize| -> Vec<usize> { (0..=200).map(|k| k * len / 200).collect::<std::collections::BTreeSet<_>>().into_iter().collect() };
    let time_marks: Vec<usize> = (0..200).map(|k| k * (bars.len() - 1) / 199).collect::<std::collections::BTreeSet<_>>().into_iter().collect();
    let avg_range = bars.iter().map(|b| b.high - b.low).sum::<f64>() / bars.len() as f64;

    let (paths, axis, dd_basis): (Vec<Option<Path>>, &str, &str) = match req.mode {
        McMode::TradeOrder | McMode::Bootstrap => {
            let marks = trade_marks(n);
            let paths = par_map(iterations, |it| {
                let mut rng = Rng(req.seed ^ (it as u64).wrapping_mul(0x9E37_79B9) ^ 0x5EED);
                let order: Vec<usize> = if req.mode == McMode::Bootstrap {
                    (0..n).map(|_| rng.below(n)).collect()
                } else {
                    let mut o: Vec<usize> = (0..n).collect();
                    for k in (1..n).rev() {
                        o.swap(k, rng.below(k + 1));
                    }
                    o
                };
                let (tick, rate) = (s.mintick, s.commission_pct / 100.0);
                let pnls: Vec<f64> = order
                    .iter()
                    .map(|&k| {
                        let t = closed[k];
                        if req.price_noise_ticks == 0.0 && req.slippage_ticks == 0.0 {
                            return t.pnl;
                        }
                        let d = if t.direction == "Long" { 1.0 } else { -1.0 };
                        let entry = t.entry_price + (req.price_noise_ticks * rng.gauss() + d * (req.slippage_ticks * rng.gauss()).abs()) * tick;
                        let exit = t.exit_price + (req.price_noise_ticks * rng.gauss() - d * (req.slippage_ticks * rng.gauss()).abs()) * tick;
                        (d * (exit - entry) * t.qty - rate * t.qty * (entry.abs() + exit.abs())) * s.pointvalue - t.swap
                    })
                    .collect();
                let r: Vec<f64> = order.iter().zip(&pnls).map(|(&k, p)| p / basis[k]).collect();
                Some(trade_path(cap, &pnls, compounding.then_some(&r[..]), &marks))
            });
            (paths, "trade", "closed-trade equity")
        }
        _ => {
            let marks = if req.mode == McMode::Combined { trade_marks(n) } else { time_marks.clone() };
            let paths = par_map(iterations, |it| {
                let mut rng = Rng(req.seed ^ (it as u64).wrapping_mul(0xD1B5_4A32_D192_ED03) ^ 0xA11);
                let uses = |m: McMode| req.mode == m || req.mode == McMode::Combined;
                let params: Params = if uses(McMode::Parameter) {
                    req.params
                        .iter()
                        .map(|p| {
                            let v = p.from + (p.to - p.from) * rng.unit();
                            let v = match p.step.filter(|s| *s > 0.0) {
                                Some(st) => round9(p.from + ((v - p.from) / st).round() * st),
                                None => v,
                            };
                            (p.id, v)
                        })
                        .collect()
                } else {
                    Params::new()
                };
                let data = if uses(McMode::Data) && req.data_noise_pct > 0.0 { Some(perturb(bars, avg_range * req.data_noise_pct / 100.0, s.mintick, &mut rng)) } else { None };
                let ex = req.exec.clone();
                let exec = uses(McMode::Execution);
                let (seed, comm) = (rng.next(), rng.range(ex.commission_pct.0, Some(ex.commission_pct.1)));
                let tweak = move |st: &mut Settings| {
                    st.seed = seed;
                    if exec {
                        (st.spread, st.spread_max) = (ex.spread.0, Some(ex.spread.1));
                        (st.slippage_ticks, st.slippage_max) = (ex.slippage_ticks.0, Some(ex.slippage_ticks.1));
                        (st.delay_ms, st.delay_max_ms) = (ex.delay_ms.0, Some(ex.delay_ms.1));
                        st.commission_pct = comm;
                        st.price_noise_ticks = ex.price_noise_ticks;
                    }
                };
                let rep = r.run(data.as_deref().unwrap_or(bars), &params, &tweak).ok()?;
                if req.mode == McMode::Combined {
                    // plus sequence risk: the re-run's trades in random order
                    let ts: Vec<&Trade> = rep.trades.iter().filter(|t| t.exit_reason != "Open").collect();
                    let rets: Vec<f64> = entry_basis(&ts, cap).iter().zip(&ts).map(|(b, t)| t.pnl / b).collect();
                    let mut order: Vec<usize> = (0..ts.len()).collect();
                    for k in (1..order.len()).rev() {
                        order.swap(k, rng.below(k + 1));
                    }
                    let pnls: Vec<f64> = order.iter().map(|&k| ts[k].pnl).collect();
                    let r: Vec<f64> = order.iter().map(|&k| rets[k]).collect();
                    return Some(trade_path(cap, &pnls, compounding.then_some(&r[..]), &marks));
                }
                let eq = &rep.equity;
                let net = rep.metrics.net_pnl;
                Some(Path {
                    net,
                    dd_pct: rep.metrics.max_drawdown_pct,
                    min_equity: eq.iter().map(|e| e.1).fold(cap, f64::min),
                    trades: rep.metrics.total_trades,
                    marks: time_marks.iter().map(|&k| eq[k.min(eq.len() - 1)].1).collect(),
                })
            });
            (paths, if req.mode == McMode::Combined { "trade" } else { "time" }, if req.mode == McMode::Combined { "closed-trade equity" } else { "intrabar equity (engine)" })
        }
    };
    let failed = paths.iter().filter(|p| p.is_none()).count();
    let ok: Vec<Path> = paths.into_iter().flatten().collect();
    if ok.is_empty() {
        return Err("every simulation failed".into());
    }
    let m = ok.len() as f64;
    let ruin_level = cap * (1.0 - req.ruin_pct / 100.0);
    let xs: Vec<i64> = match axis {
        "time" => time_marks.iter().map(|&k| bars[k].time).collect(),
        _ => trade_marks(n).iter().map(|&k| k as i64).collect(),
    };
    let bands = xs
        .iter()
        .enumerate()
        .filter(|(j, _)| ok.iter().all(|p| p.marks.len() > *j))
        .map(|(j, &x)| {
            let mut v: Vec<f64> = ok.iter().map(|p| p.marks[j]).collect();
            v.sort_by(f64::total_cmp);
            (x, [0.05, 0.25, 0.5, 0.75, 0.95].map(|q| percentile(&v, q)))
        })
        .collect();
    let base_closed: Vec<&Trade> = closed.clone();
    let baseline = Summary::of(&base_closed, cap);
    Ok(McOut {
        mode: req.mode,
        iterations,
        failed,
        initial_capital: cap,
        final_equity: dist(ok.iter().map(|p| cap + p.net).collect()),
        net_pnl: dist(ok.iter().map(|p| p.net).collect()),
        max_drawdown_pct: dist(ok.iter().map(|p| p.dd_pct).collect()),
        trades: dist(ok.iter().map(|p| p.trades as f64).collect()),
        prob_profit: ok.iter().filter(|p| p.net > 0.0).count() as f64 / m,
        prob_ruin: ok.iter().filter(|p| p.min_equity <= ruin_level).count() as f64 / m,
        ruin_pct: req.ruin_pct,
        baseline_net_pnl: base.metrics.net_pnl,
        baseline_max_drawdown_pct: if rerun && req.mode != McMode::Combined { base.metrics.max_drawdown_pct } else { baseline.max_dd_pct },
        band_axis: axis,
        bands,
        dd_basis,
    })
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Dist {
    pub mean: f64,
    pub std: f64,
    pub p5: f64,
    pub p25: f64,
    pub p50: f64,
    pub p75: f64,
    pub p95: f64,
    pub min: f64,
    pub max: f64,
    /// 30 equal-width bins between min and max
    pub hist: Vec<usize>,
}

pub fn percentile(sorted: &[f64], q: f64) -> f64 {
    let pos = q * (sorted.len() - 1) as f64;
    let (lo, hi) = (pos.floor() as usize, pos.ceil() as usize);
    sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo as f64)
}

pub fn dist(mut v: Vec<f64>) -> Dist {
    v.sort_by(f64::total_cmp);
    let n = v.len() as f64;
    let mean = v.iter().sum::<f64>() / n;
    let std = (v.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / n).sqrt();
    let (min, max) = (v[0], v[v.len() - 1]);
    let mut hist = vec![0; 30];
    for x in &v {
        let k = if max > min { (((x - min) / (max - min)) * 30.0) as usize } else { 0 };
        hist[k.min(29)] += 1;
    }
    Dist { mean, std, p5: percentile(&v, 0.05), p25: percentile(&v, 0.25), p50: percentile(&v, 0.5), p75: percentile(&v, 0.75), p95: percentile(&v, 0.95), min, max, hist }
}
