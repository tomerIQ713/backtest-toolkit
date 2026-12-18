//! Backtest engine CLI: reads one JSON request on stdin, writes one JSON result on stdout.
//! If a Pine script needs other data (request.security), it answers `{"needs": [...]}` and the
//! caller retries with that data in `extra`.
//! With `analysis`, it runs a robustness study instead (see analysis.rs / lab.rs) and answers `{"analysis": ...}`.
//! Add native Rust strategies by implementing `engine::Strategy` and a `Spec` variant.
mod analysis;
mod edges;
mod engine;
mod features;
mod lab;
mod pine;
mod rng;
mod ta;

use analysis::{Params, Runner};
use engine::{Bar, Costs, Ctx, Metrics, Order, Price, Report, Settings, Strategy, Trade};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Read;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    bars: Vec<Bar>,
    settings: Settings,
    strategy: Spec,
    #[serde(default)]
    chart: Option<ChartIn>,
    /// "SYMBOL|TF" -> bars, for request.security
    #[serde(default)]
    extra: HashMap<String, Vec<Bar>>,
    /// input id -> value, replacing the script's defaults
    #[serde(default)]
    inputs: HashMap<String, f64>,
    #[serde(default)]
    analysis: Option<AnalysisReq>,
    /// higher timeframe for regime features: "1h" | "4h" | "1D" | "1W" (default: day, or week on daily charts)
    #[serde(default)]
    htf: Option<String>,
    /// lower-timeframe bars for the bar magnifier (empty = assumed intrabar path)
    #[serde(default)]
    ltf: Vec<Bar>,
}

#[derive(Deserialize, Clone)]
struct ChartIn {
    symbol: String,
    tf: String,
    #[serde(default)]
    tz: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
enum Spec {
    MaCross { fast: usize, slow: usize, ma_type: MaType, long_only: bool },
    Pine { code: String },
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
enum AnalysisReq {
    Sweep { params: Vec<analysis::Range>, split: f64 },
    WalkForward { params: Vec<analysis::Range>, folds: usize, is_ratio: f64, anchored: bool, objective: analysis::Objective, min_trades: usize },
    Costs { stress: analysis::Stress, spreads: Vec<f64>, commissions: Vec<f64> },
    MonteCarlo(analysis::McRequest),
    ExitLab(lab::LabRequest),
    Edges(edges::EdgeRequest),
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum MaType {
    Sma,
    Ema,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Output {
    metrics: Metrics,
    trades: Vec<Trade>,
    equity: Vec<(i64, f64)>,
    plots: Vec<PlotOut>,
    overlay: bool,
    markers: Vec<pine::Marker>,
    drawings: pine::Drawings,
    warnings: Vec<String>,
    notes: Vec<String>,
    logs: Vec<pine::Log>,
    /// tunable inputs (optimization parameters)
    inputs: Vec<pine::InputDef>,
    /// per-trade context, parallel to `trades`
    features: Vec<features::Features>,
    costs: Costs,
    /// starting capital actually used (the script's declaration can override the panel)
    initial_capital: f64,
    /// chart bars whose intrabar path came from lower-timeframe data
    magnified_bars: usize,
    unmatched_bars: usize,
}

#[derive(Serialize)]
struct PlotOut {
    title: String,
    /// (time, value, color or null for the default)
    points: Vec<(i64, f64, Option<String>)>,
    histogram: bool,
    width: f64,
}

#[derive(Serialize)]
struct Need {
    symbol: String,
    tf: String,
}

/// Demo native strategy: long on fast/slow MA crossover, short (or flat if long_only) on crossunder.
struct MaCross {
    fast: Ma,
    slow: Ma,
    cross: ta::Cross,
    long_only: bool,
    plots: [Vec<f64>; 2],
    names: (usize, usize),
}

enum Ma {
    Sma(ta::Sma),
    Ema(ta::Ema),
}

impl Ma {
    fn new(t: MaType, len: usize) -> Self {
        match t {
            MaType::Sma => Ma::Sma(ta::Sma::new(len)),
            MaType::Ema => Ma::Ema(ta::Ema::new(len)),
        }
    }
    fn next(&mut self, x: f64) -> f64 {
        match self {
            Ma::Sma(m) => m.next(x),
            Ma::Ema(m) => m.next(x),
        }
    }
}

impl Strategy for MaCross {
    fn on_bar(&mut self, i: usize, bars: &[Bar], _: &Ctx, orders: &mut Vec<Order>) -> Result<(), String> {
        let (f, s) = (self.fast.next(bars[i].close), self.slow.next(bars[i].close));
        self.plots[0].push(f);
        self.plots[1].push(s);
        let (up, down) = self.cross.next(f, s);
        let entry = |id: &str, dir: f64| Order::Entry { id: id.into(), dir, qty: None, price: Price::default() };
        if up {
            orders.push(entry("Long", 1.0));
        }
        if down {
            orders.push(if self.long_only { Order::Close { id: None, qty: None, qty_pct: None, immediately: false } } else { entry("Short", -1.0) });
        }
        Ok(())
    }
}

fn line(title: String, bars: &[Bar], values: &[f64]) -> PlotOut {
    let points = bars.iter().zip(values).filter(|(_, v)| v.is_finite()).map(|(b, v)| (b.time, *v, None)).collect();
    PlotOut { title, points, histogram: false, width: 2.0 }
}

enum Outcome {
    Done(Box<Output>),
    Needs(Vec<Need>),
    Analysis(serde_json::Value),
}

/// Builds and runs the requested strategy; shared by the plain backtest and every analysis re-run.
struct Job<'a> {
    spec: &'a Spec,
    chart: pine::Chart,
    extra: &'a HashMap<String, Vec<Bar>>,
    /// settings from the request, before the script's declaration
    raw: Settings,
    /// after the declaration: what the plain backtest uses
    base: Settings,
    /// the user's input values
    inputs: Params,
    intraday: bool,
    htf: Option<i64>,
    ltf: &'a [Bar],
    /// address of the chart bars: the magnifier data only applies to them (not to perturbed copies)
    bars_at: usize,
}

impl Job<'_> {
    fn ltf_for(&self, bars: &[Bar]) -> &[Bar] {
        if bars.as_ptr() as usize == self.bars_at { self.ltf } else { &[] }
    }
}

fn ma_inputs(fast: usize, slow: usize) -> Vec<pine::InputDef> {
    let def = |id, title: &str, v: usize| pine::InputDef { id, title: title.into(), kind: "int", defval: v as f64, min: Some(1.0), max: None, step: Some(1.0), options: vec![] };
    vec![def(0, "Fast length", fast), def(1, "Slow length", slow)]
}

impl Job<'_> {
    fn pine(&self, code: &str, params: &Params) -> Result<pine::Pine, String> {
        let mut all = self.inputs.clone();
        all.extend(params);
        let mut p = pine::Pine::compile_with(code, self.chart.clone(), &all)?;
        for (symbol, tf) in p.needs() {
            if let Some(b) = self.extra.get(&format!("{symbol}|{tf}")) {
                p.provide(symbol, tf, b.clone());
            }
        }
        Ok(p)
    }
    fn ma_cross(&self, params: &Params) -> Result<MaCross, String> {
        let Spec::MaCross { fast, slow, ma_type, long_only } = *self.spec else { unreachable!() };
        let get = |id: usize, d: usize| params.get(&id).or(self.inputs.get(&id)).map_or(d, |v| v.round().max(0.0) as usize);
        let (fast, slow) = (get(0, fast), get(1, slow));
        if fast == 0 || slow == 0 {
            return Err("MA lengths must be >= 1".into());
        }
        Ok(MaCross { fast: Ma::new(ma_type, fast), slow: Ma::new(ma_type, slow), cross: ta::Cross::new(), long_only, plots: [vec![], vec![]], names: (fast, slow) })
    }
}

impl Runner for Job<'_> {
    fn run(&self, bars: &[Bar], params: &Params, tweak: &(dyn Fn(&mut Settings) + Sync)) -> Result<Report, String> {
        let mut s = self.raw.clone();
        match self.spec {
            Spec::MaCross { .. } => {
                let mut st = self.ma_cross(params)?;
                tweak(&mut s);
                engine::run_ltf(bars, self.ltf_for(bars), &s, &mut st)
            }
            Spec::Pine { code } => {
                let mut p = self.pine(code, params)?;
                p.apply_decl(&mut s);
                tweak(&mut s);
                engine::run_ltf(bars, self.ltf_for(bars), &s, &mut p)
            }
        }
    }
    fn settings(&self) -> &Settings {
        &self.base
    }
}

fn analyze(job: &Job, bars: &[Bar], req: &AnalysisReq) -> Result<serde_json::Value, String> {
    fn json<T: Serialize>(v: Result<T, String>) -> Result<serde_json::Value, String> {
        v.map(|v| serde_json::to_value(v).expect("serializable"))
    }
    match req {
        AnalysisReq::Sweep { params, split } => json(analysis::sweep(job, bars, params, *split)),
        AnalysisReq::WalkForward { params, folds, is_ratio, anchored, objective, min_trades } => {
            json(analysis::walk_forward(job, bars, params, *folds, *is_ratio, *anchored, *objective, *min_trades))
        }
        AnalysisReq::Costs { stress, spreads, commissions } => json(analysis::costs(job, bars, stress, spreads, commissions)),
        AnalysisReq::MonteCarlo(mc) => {
            let base = job.run(bars, &Params::new(), &|_| {})?;
            json(analysis::monte_carlo(job, bars, &base, mc))
        }
        AnalysisReq::ExitLab(l) => {
            let base = job.run(bars, &Params::new(), &|_| {})?;
            json(lab::run(bars, &base.trades, job.settings(), l))
        }
        AnalysisReq::Edges(e) => {
            let base = job.run(bars, &Params::new(), &|_| {})?;
            let f = features::compute(bars, &base.trades, job.settings(), job.intraday, job.htf);
            json(edges::run(&base.trades, &f, e))
        }
    }
}

fn run(input: &str) -> Result<Outcome, String> {
    let inp: Input = serde_json::from_str(input).map_err(|e| format!("bad request: {e}"))?;
    let bars = &inp.bars;
    let chart = inp.chart.clone().map_or(pine::Chart { symbol: "CHART".into(), tf: "1D".into(), tz: None }, |c| pine::Chart { symbol: c.symbol, tf: c.tf, tz: c.tz });
    let intraday = !matches!(chart.tf.as_str(), "1D" | "D" | "1W" | "W" | "1M" | "M");
    let inputs: Params = inp.inputs.iter().filter_map(|(k, v)| Some((k.parse().ok()?, *v))).collect();
    let htf = match inp.htf.as_deref() {
        None | Some("") => None,
        Some("1h") => Some(3600),
        Some("4h") => Some(14_400),
        Some("1D" | "D") => Some(86_400),
        Some("1W" | "W") => Some(604_800),
        Some(x) => return Err(format!("unsupported higher timeframe '{x}' (use 1h, 4h, 1D or 1W)")),
    };
    let mut job = Job { spec: &inp.strategy, chart, extra: &inp.extra, raw: inp.settings.clone(), base: inp.settings.clone(), inputs, intraday, htf, ltf: &inp.ltf, bars_at: bars.as_ptr() as usize };
    let mut out = Output {
        metrics: Metrics::default(),
        trades: vec![],
        equity: vec![],
        plots: vec![],
        overlay: true,
        markers: vec![],
        drawings: pine::Drawings::default(),
        warnings: vec![],
        notes: vec![],
        logs: vec![],
        inputs: vec![],
        features: vec![],
        costs: Costs::default(),
        initial_capital: 0.0,
        magnified_bars: 0,
        unmatched_bars: 0,
    };
    let report = match &inp.strategy {
        Spec::MaCross { fast, slow, ma_type, .. } => {
            out.inputs = ma_inputs(*fast, *slow);
            if let Some(req) = &inp.analysis {
                return analyze(&job, bars, req).map(Outcome::Analysis);
            }
            let mut st = job.ma_cross(&Params::new())?;
            let r = engine::run_ltf(bars, &inp.ltf, &job.base, &mut st)?;
            let name = match ma_type {
                MaType::Sma => "SMA",
                MaType::Ema => "EMA",
            };
            let (f, s) = st.names;
            let [fp, sp] = st.plots;
            out.plots = vec![line(format!("Fast {name} {f}"), bars, &fp), line(format!("Slow {name} {s}"), bars, &sp)];
            r
        }
        Spec::Pine { code } => {
            let mut p = job.pine(code, &Params::new())?;
            let needs = p.needs();
            if !needs.is_empty() {
                return Ok(Outcome::Needs(needs.into_iter().map(|(symbol, tf)| Need { symbol, tf }).collect()));
            }
            out.notes.extend(p.apply_decl(&mut job.base));
            out.inputs = p.inputs.clone();
            if let Some(req) = &inp.analysis {
                return analyze(&job, bars, req).map(Outcome::Analysis);
            }
            let r = engine::run_ltf(bars, &inp.ltf, &job.base, &mut p)?;
            out.plots = p
                .plots
                .iter()
                .map(|pl| {
                    let points = bars
                        .iter()
                        .enumerate()
                        .filter_map(|(k, b)| {
                            let v = pl.values[k];
                            let c = pl.colors.get(k).copied().unwrap_or(f64::INFINITY);
                            // na color hides the point, like TradingView
                            (v.is_finite() && !c.is_nan()).then(|| (b.time, v, if c.is_infinite() { None } else { pine::css(c) }))
                        })
                        .collect();
                    PlotOut { title: pl.title.clone(), points, histogram: matches!(pl.style, 2 | 3), width: pl.width }
                })
                .collect();
            out.overlay = p.decl.overlay;
            out.drawings = p.drawings(bars);
            out.markers = std::mem::take(&mut p.markers);
            out.logs = std::mem::take(&mut p.logs).into();
            out.warnings = std::mem::take(&mut p.warnings);
            r
        }
    };
    let settings = &job.base;
    out.initial_capital = settings.initial_capital;
    (out.magnified_bars, out.unmatched_bars) = (report.magnified_bars, report.unmatched_bars);
    out.features = features::compute(bars, &report.trades, settings, intraday, job.htf);
    (out.metrics, out.trades, out.equity, out.costs) = (report.metrics, report.trades, report.equity, report.costs);
    Ok(Outcome::Done(Box::new(out)))
}

fn main() {
    let mut input = String::new();
    if let Err(e) = std::io::stdin().read_to_string(&mut input) {
        println!("{}", serde_json::json!({ "error": e.to_string() }));
        std::process::exit(1);
    }
    match run(&input) {
        Ok(Outcome::Done(out)) => println!("{}", serde_json::to_string(&out).expect("serializable")),
        Ok(Outcome::Needs(needs)) => println!("{}", serde_json::json!({ "needs": needs })),
        Ok(Outcome::Analysis(v)) => println!("{}", serde_json::json!({ "analysis": v })),
        Err(e) => {
            println!("{}", serde_json::json!({ "error": e }));
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn done(o: Outcome) -> Output {
        match o {
            Outcome::Done(o) => *o,
            Outcome::Needs(_) | Outcome::Analysis(_) => panic!("expected a backtest"),
        }
    }

    #[test]
    fn rust_and_pine_ma_cross_trade_identically() {
        let bars: Vec<serde_json::Value> = (0..400)
            .map(|k| {
                let c = 100.0 + 10.0 * (k as f64 / 9.0).sin() + (k as f64 / 3.1).cos() * 2.0;
                serde_json::json!({ "time": k * 3600, "open": c - 0.4, "high": c + 1.1, "low": c - 1.3, "close": c })
            })
            .collect();
        let settings = serde_json::json!({ "initialCapital": 10000, "qtyType": "percent_of_equity", "qty": 100,
            "commissionPct": 0.05, "slippageTicks": 2, "mintick": 0.01, "stopLossPct": 3, "takeProfitPct": null, "trailingPct": 4 });
        let req = |strategy: serde_json::Value| serde_json::json!({ "bars": bars, "settings": settings, "strategy": strategy }).to_string();
        let rust = done(run(&req(serde_json::json!({ "kind": "ma_cross", "fast": 10, "slow": 30, "maType": "sma", "longOnly": false }))).unwrap());
        let code = "strategy('MA', overlay=true)\nf = ta.sma(close, 10)\ns = ta.sma(close, 30)\nif ta.crossover(f, s)\n    strategy.entry('Long', strategy.long)\nif ta.crossunder(f, s)\n    strategy.entry('Short', strategy.short)";
        let pine = done(run(&req(serde_json::json!({ "kind": "pine", "code": code }))).unwrap());
        assert!(rust.trades.len() > 5);
        assert_eq!(serde_json::to_string(&rust.trades).unwrap(), serde_json::to_string(&pine.trades).unwrap());
        assert_eq!(rust.metrics.net_pnl, pine.metrics.net_pnl);
    }

    fn wave_bars(n: usize) -> Vec<serde_json::Value> {
        (0..n)
            .map(|k| {
                let c = 100.0 + 10.0 * (k as f64 / 9.0).sin() + (k as f64 / 3.1).cos() * 2.0 + (k as f64 / 41.0).sin() * 6.0;
                serde_json::json!({ "time": k * 3600, "open": c - 0.4, "high": c + 1.1, "low": c - 1.3, "close": c, "volume": 100 + k % 7 })
            })
            .collect()
    }

    fn analysis(req: serde_json::Value) -> serde_json::Value {
        let settings = serde_json::json!({ "initialCapital": 10000, "qtyType": "fixed", "qty": 10, "commissionPct": 0.02, "slippageTicks": 1,
            "mintick": 0.01, "stopLossPct": 2, "takeProfitPct": null, "trailingPct": null, "spread": 0.04 });
        let body = serde_json::json!({ "bars": wave_bars(600), "settings": settings, "chart": { "symbol": "T", "tf": "1h" },
            "strategy": { "kind": "ma_cross", "fast": 10, "slow": 30, "maType": "sma", "longOnly": false }, "analysis": req });
        match run(&body.to_string()).unwrap() {
            Outcome::Analysis(v) => v,
            _ => panic!("expected analysis"),
        }
    }

    #[test]
    fn sweep_cells_match_plain_backtests_and_split_adds_up() {
        let v = analysis(serde_json::json!({ "kind": "sweep", "split": 0.7, "params": [{ "id": 0, "from": 5, "to": 15, "step": 5 }, { "id": 1, "from": 20, "to": 30, "step": 10 }] }));
        let cells = v["cells"].as_array().unwrap();
        assert_eq!(cells.len(), 6);
        let base = cells.iter().find(|c| c["values"] == serde_json::json!([10.0, 30.0])).unwrap();
        let settings = serde_json::json!({ "initialCapital": 10000, "qtyType": "fixed", "qty": 10, "commissionPct": 0.02, "slippageTicks": 1,
            "mintick": 0.01, "stopLossPct": 2, "takeProfitPct": null, "trailingPct": null, "spread": 0.04 });
        let plain = done(run(&serde_json::json!({ "bars": wave_bars(600), "settings": settings, "chart": { "symbol": "T", "tf": "1h" },
            "strategy": { "kind": "ma_cross", "fast": 10, "slow": 30, "maType": "sma", "longOnly": false } }).to_string()).unwrap());
        assert_eq!(base["full"]["net"].as_f64().unwrap(), plain.metrics.net_pnl);
        let (is, oos) = (&base["is"], &base["oos"]);
        assert_eq!(is["trades"].as_u64().unwrap() + oos["trades"].as_u64().unwrap(), plain.metrics.total_trades as u64);
        assert!((is["net"].as_f64().unwrap() + oos["net"].as_f64().unwrap() - plain.metrics.net_pnl).abs() < 1e-6);
        assert_eq!(plain.features.len(), plain.trades.len());
        assert!(plain.trades.iter().all(|t| t.init_stop.is_some())); // the panel's 2% stop
    }

    #[test]
    fn walk_forward_costs_monte_carlo_and_lab_run() {
        let wf = analysis(serde_json::json!({ "kind": "walk_forward", "params": [{ "id": 0, "from": 5, "to": 15, "step": 5 }], "folds": 3, "isRatio": 2,
            "anchored": false, "objective": "net_profit", "minTrades": 1 }));
        assert_eq!(wf["folds"].as_array().unwrap().len(), 3);
        let oos: u64 = wf["folds"].as_array().unwrap().iter().map(|f| f["oos"]["trades"].as_u64().unwrap()).sum();
        assert_eq!(oos, wf["oos"]["trades"].as_u64().unwrap());

        let c = analysis(serde_json::json!({ "kind": "costs", "stress": { "spreadMult": 3, "slippageMult": 2, "commissionMult": 2, "delayMs": 0, "swapMult": 1 },
            "spreads": [0, 0.5, 1, 2, 4], "commissions": [0, 0.1] }));
        let net = |k: usize| c["scenarios"][k]["summary"]["net"].as_f64().unwrap();
        assert!(net(0) > net(1) && net(1) > net(2), "{c}");
        assert_eq!(c["spread"].as_array().unwrap().len(), 5);

        for mode in ["trade_order", "bootstrap", "parameter", "execution", "data", "combined"] {
            let mc = analysis(serde_json::json!({ "kind": "monte_carlo", "mode": mode, "iterations": 40, "seed": 1, "params": [{ "id": 0, "from": 8, "to": 12, "step": 1 }],
                "exec": { "spread": [0, 0.2], "slippageTicks": [0, 3], "delayMs": [0, 500], "commissionPct": [0, 0.05], "priceNoiseTicks": 1 }, "dataNoisePct": 5 }));
            assert_eq!(mc["failed"], 0, "{mode}");
            let d = &mc["netPnl"];
            assert!(d["p5"].as_f64().unwrap() <= d["p95"].as_f64().unwrap(), "{mode}");
            assert!(!mc["bands"].as_array().unwrap().is_empty(), "{mode}");
        }
        // reshuffling fixed-size trades changes the path, never the total
        let to = analysis(serde_json::json!({ "kind": "monte_carlo", "mode": "trade_order", "iterations": 300, "seed": 9 }));
        let base = to["baselineNetPnl"].as_f64().unwrap();
        assert!((to["netPnl"]["min"].as_f64().unwrap() - base).abs() < 1e-6 && (to["netPnl"]["max"].as_f64().unwrap() - base).abs() < 1e-6);
        assert!(to["maxDrawdownPct"]["min"].as_f64().unwrap() < to["maxDrawdownPct"]["max"].as_f64().unwrap());
        // execution noise only costs money on average
        let ex = analysis(serde_json::json!({ "kind": "monte_carlo", "mode": "execution", "iterations": 30, "seed": 3,
            "exec": { "spread": [0.5, 1.0], "slippageTicks": [2, 5], "delayMs": [0, 0], "commissionPct": [0.05, 0.1], "priceNoiseTicks": 0 } }));
        assert!(ex["netPnl"]["max"].as_f64().unwrap() < ex["baselineNetPnl"].as_f64().unwrap());

        let lab = analysis(serde_json::json!({ "kind": "exit_lab", "window": 10, "horizon": 100 }));
        assert_eq!(lab["rows"].as_array().unwrap().len(), 6 * 5 * 7);
        assert!(lab["efficiency"]["trades"].as_u64().unwrap() > 5);
    }

    #[test]
    fn edge_discovery_searches_and_corrects_for_it() {
        let settings = serde_json::json!({ "initialCapital": 10000, "qtyType": "fixed", "qty": 10, "commissionPct": 0, "slippageTicks": 0, "mintick": 0.01, "stopLossPct": 1.5 });
        let req = |kind: serde_json::Value| serde_json::json!({ "bars": wave_bars(3000), "settings": settings, "chart": { "symbol": "T", "tf": "1h" },
            "strategy": { "kind": "ma_cross", "fast": 3, "slow": 8, "maType": "ema", "longOnly": false }, "analysis": kind }).to_string();
        let v = match run(&req(serde_json::json!({ "kind": "edges", "split": 0.7, "maxConditions": 3, "minTrades": 15, "permutations": 100, "seed": 1 }))).unwrap() {
            Outcome::Analysis(v) => v,
            _ => panic!(),
        };
        let hyp = v["hypotheses"].as_u64().unwrap();
        assert!(hyp > 100, "{v}");
        // after searching that many combinations, luck alone reaches a sizeable t
        assert!(v["tThreshold"].as_f64().unwrap() > 2.0);
        for e in v["positive"].as_array().unwrap() {
            let (t, adj) = (e["is"]["t"].as_f64().unwrap(), e["adjustedP"].as_f64().unwrap());
            assert!(t > 0.0 && adj >= e["rawP"].as_f64().unwrap() - 1e-9, "{e}");
            assert!(e["is"]["trades"].as_u64().unwrap() >= 15);
        }
    }

    #[test]
    fn pine_inputs_are_listed_and_overridable() {
        let code = "strategy('MA', overlay=true)\nf = ta.sma(close, input.int(10, 'Fast', minval=1))\ns = ta.sma(close, input.int(30, 'Slow'))\nif ta.crossover(f, s)\n    strategy.entry('Long', strategy.long)\nif ta.crossunder(f, s)\n    strategy.entry('Short', strategy.short)";
        let settings = serde_json::json!({ "initialCapital": 10000, "qtyType": "fixed", "qty": 1, "commissionPct": 0, "slippageTicks": 0, "mintick": 0.01 });
        let req = |inputs: serde_json::Value| serde_json::json!({ "bars": wave_bars(400), "settings": settings, "strategy": { "kind": "pine", "code": code }, "inputs": inputs }).to_string();
        let a = done(run(&req(serde_json::json!({}))).unwrap());
        assert_eq!(a.inputs.iter().map(|i| (i.title.as_str(), i.defval, i.min)).collect::<Vec<_>>(), vec![("Fast", 10.0, Some(1.0)), ("Slow", 30.0, None)]);
        let fast = a.inputs[0].id.to_string();
        let b = done(run(&req(serde_json::json!({ fast.clone(): 5 }))).unwrap());
        let rust = |f: usize| done(run(&serde_json::json!({ "bars": wave_bars(400), "settings": settings, "strategy": { "kind": "ma_cross", "fast": f, "slow": 30, "maType": "sma", "longOnly": false } }).to_string()).unwrap());
        assert_eq!(b.metrics.net_pnl, rust(5).metrics.net_pnl);
        assert_eq!(a.metrics.net_pnl, rust(10).metrics.net_pnl);
        // a string choice: SMA vs EMA
        let code = "strategy('MA', overlay=true)\nt = input.string('SMA', 'Type', options=['SMA', 'EMA'])\nf = t == 'SMA' ? ta.sma(close, 10) : ta.ema(close, 10)\ns = t == 'SMA' ? ta.sma(close, 30) : ta.ema(close, 30)\nif ta.crossover(f, s)\n    strategy.entry('Long', strategy.long)\nif ta.crossunder(f, s)\n    strategy.entry('Short', strategy.short)";
        let req = |inputs: serde_json::Value| serde_json::json!({ "bars": wave_bars(400), "settings": settings, "strategy": { "kind": "pine", "code": code }, "inputs": inputs }).to_string();
        let a = done(run(&req(serde_json::json!({}))).unwrap());
        assert_eq!((a.inputs[0].kind, a.inputs[0].defval, a.inputs[0].options.len()), ("string", 0.0, 2));
        let b = done(run(&req(serde_json::json!({ a.inputs[0].id.to_string(): 1 }))).unwrap());
        let rust = |t: &str| done(run(&serde_json::json!({ "bars": wave_bars(400), "settings": settings, "strategy": { "kind": "ma_cross", "fast": 10, "slow": 30, "maType": t, "longOnly": false } }).to_string()).unwrap());
        assert_eq!(a.metrics.net_pnl, rust("sma").metrics.net_pnl);
        assert_eq!(b.metrics.net_pnl, rust("ema").metrics.net_pnl);
    }

    #[test]
    fn security_data_round_trip() {
        let bars = serde_json::json!([{ "time": 0, "open": 1, "high": 1, "low": 1, "close": 1 }]);
        let settings = serde_json::json!({ "initialCapital": 1000, "qtyType": "fixed", "qty": 1, "commissionPct": 0, "slippageTicks": 0, "mintick": 0.01 });
        let code = "d = request.security('OANDA:XAUUSD', 'D', close)\nplot(d)";
        let mut req = serde_json::json!({ "bars": bars, "settings": settings, "strategy": { "kind": "pine", "code": code }, "chart": { "symbol": "SPX", "tf": "1h" } });
        match run(&req.to_string()).unwrap() {
            Outcome::Needs(n) => assert_eq!((n[0].symbol.as_str(), n[0].tf.as_str()), ("OANDA:XAUUSD", "1D")),
            _ => panic!("should ask for data"),
        }
        req["extra"] = serde_json::json!({ "OANDA:XAUUSD|1D": [{ "time": 0, "open": 5, "high": 5, "low": 5, "close": 5 }] });
        let out = done(run(&req.to_string()).unwrap());
        assert_eq!(out.plots[0].points[0].1, 5.0);
    }
}
