//! Entry / exit lab. Takes the strategy's own signals (the bars whose close generated its entries)
//! and replays each one independently with alternative entry, stop and target rules, on the same
//! intrabar path model as the engine (open -> nearer extreme -> far extreme -> close), paying the
//! configured spread, slippage and commission. Results are in R (initial risk) so rules with
//! different stop distances compare fairly.
//! Also: exit efficiency of the actual trades, i.e. how far they ran before their stop, and what each
//! fixed-R target or partial-exit plan would have made on the same trades.
//! Shorts are simulated as longs on negated prices, which keeps every rule symmetric.
use crate::engine::{Bar, Settings, Trade};
use crate::ta::{Atr, Stdev};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LabRequest {
    /// bars an entry rule may wait after the signal
    pub window: usize,
    /// max bars in a trade; then it exits at the close ("time exit")
    pub horizon: usize,
}

pub const ENTRIES: [&str; 6] = ["Market (next open)", "Limit pullback 0.5 ATR", "Confirmation candle", "Break of structure", "FVG retracement", "Liquidity sweep"];
pub const STOPS: [&str; 5] = ["Fixed 1%", "ATR 1.5×", "Swing low/high (10)", "Structure pivot", "Volatility 2.5σ"];
pub const TARGETS: [&str; 7] = ["1R", "2R", "3R", "Prev high/low (20)", "ATR 3×", "Chandelier trail 3 ATR", "50% @1R, BE, rest @3R"];
const TP_LEVELS: [f64; 10] = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 2.5, 3.0, 4.0, 5.0];

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub entry: &'static str,
    pub stop: &'static str,
    pub target: &'static str,
    pub signals: usize,
    pub filled: usize,
    pub win_rate: f64,
    pub avg_r: f64,
    pub total_r: f64,
    pub profit_factor: Option<f64>,
    pub max_dd_r: f64,
    pub avg_bars: f64,
    /// signals whose stop/target rule had no valid level and used the ATR / 2R fallback
    pub fallbacks: usize,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TpLevel {
    pub r: f64,
    pub hit_rate: f64,
    pub expectancy: f64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Scheme {
    pub name: String,
    pub expectancy: f64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Efficiency {
    pub trades: usize,
    /// "strategy stops" or "ATR 1.5× stops (the strategy sets none)"
    pub basis: String,
    /// how far trades ran (in R) before their stop or the horizon: (label, count)
    pub mfe_hist: Vec<(String, usize)>,
    pub tp: Vec<TpLevel>,
    pub schemes: Vec<Scheme>,
    /// the trades as the strategy actually exited them
    pub actual_avg_r: f64,
    /// winners' realized R / their max favorable R
    pub captured: Option<f64>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LabOut {
    pub signals: usize,
    pub rows: Vec<Row>,
    pub efficiency: Option<Efficiency>,
}

/// A point on the intrabar path: bar, segment (from point `seg` to `seg + 1`; 3 = bar done), mid price.
#[derive(Clone, Copy, Debug)]
struct Pos {
    bar: usize,
    seg: usize,
    at: f64,
}

#[derive(Clone, Copy, Debug)]
struct Entry {
    pos: Pos,
    /// fill price (long space)
    px: f64,
}

struct Plan {
    stop: f64,
    /// (level, fraction of the position), ascending
    targets: Vec<(f64, f64)>,
    trail: Option<f64>,
    breakeven: bool,
}

#[derive(Debug)]
struct Outcome {
    r: f64,
    bars: usize,
    mfe_r: f64,
}

struct Lab<'a> {
    bars: &'a [Bar],
    atr: Vec<f64>,
    sd: Vec<f64>,
    h: f64,
    slip: f64,
    comm: f64,
    tick: f64,
}

impl Lab<'_> {
    /// Intrabar path in long space for direction `d`.
    fn pts(&self, j: usize, d: f64) -> [f64; 4] {
        let b = &self.bars[j];
        let p = if b.high - b.open < b.open - b.low { [b.open, b.high, b.low, b.close] } else { [b.open, b.low, b.high, b.close] };
        p.map(|x| d * x)
    }
    fn hi(&self, j: usize, d: f64) -> f64 {
        if d > 0.0 { self.bars[j].high } else { -self.bars[j].low }
    }
    fn lo(&self, j: usize, d: f64) -> f64 {
        if d > 0.0 { self.bars[j].low } else { -self.bars[j].high }
    }
    fn close(&self, j: usize, d: f64) -> f64 {
        d * self.bars[j].close
    }

    fn market(&self, j: usize, d: f64) -> Option<Entry> {
        (j < self.bars.len()).then(|| {
            let o = self.pts(j, d)[0];
            Entry { pos: Pos { bar: j, seg: 0, at: o }, px: o + self.h + self.slip }
        })
    }

    /// Resting buy (long space): a limit fills when the ask reaches `level` from above, a stop from below.
    fn resting(&self, d: f64, level: f64, stop: bool, from: usize, to: usize) -> Option<Entry> {
        let trig = level - self.h;
        for j in from..=to.min(self.bars.len().saturating_sub(1)) {
            let p = self.pts(j, d);
            if (stop && p[0] >= trig) || (!stop && p[0] <= trig) {
                let px = p[0] + self.h + if stop { self.slip } else { 0.0 };
                return Some(Entry { pos: Pos { bar: j, seg: 0, at: p[0] }, px });
            }
            for g in 0..3 {
                let (a, b) = (p[g], p[g + 1]);
                if (stop && a < trig && b >= trig) || (!stop && a > trig && b <= trig) {
                    return Some(Entry { pos: Pos { bar: j, seg: g, at: trig }, px: level + if stop { self.slip } else { 0.0 } });
                }
            }
        }
        None
    }

    /// Walks the trade from its fill until everything is closed or the horizon ends.
    fn manage(&self, d: f64, e: Entry, plan: &Plan, horizon: usize) -> Option<Outcome> {
        let risk = e.px - plan.stop;
        if !(risk > 0.0) {
            return None;
        }
        let (h, slip) = (self.h, self.slip);
        let mut t = Tally { left: 1.0, gross: 0.0, comm: self.comm * e.px.abs(), rate: self.comm, entry: e.px };
        let (mut stop, mut next, mut ext, mut mfe) = (plan.stop, 0, e.pos.at, 0.0_f64);
        let last = (e.pos.bar + horizon).min(self.bars.len() - 1);
        let out = |t: &Tally, j: usize, mfe: f64| Some(Outcome { r: (t.gross - t.comm) / risk, bars: j - e.pos.bar, mfe_r: mfe / risk });
        for j in e.pos.bar..=last {
            let p = self.pts(j, d);
            let (mut g, mut cur) = if j == e.pos.bar { (e.pos.seg, e.pos.at) } else { (0, p[0]) };
            if j > e.pos.bar {
                // gaps: anything already through its level fills at the open
                while let Some(&(lv, f)) = plan.targets.get(next) {
                    if cur - h < lv {
                        break;
                    }
                    t.take(cur - h, f);
                    next += 1;
                    if plan.breakeven {
                        stop = stop.max(e.px);
                    }
                }
                mfe = mfe.max(cur - e.px);
                let eff = plan.trail.map_or(stop, |k| stop.max(ext - k));
                if t.left <= 1e-12 || cur - h <= eff {
                    t.take(cur - h - slip, 1.0);
                    return out(&t, j, mfe);
                }
                ext = ext.max(cur);
            }
            while g < 3 {
                let z = p[g + 1];
                if z > cur {
                    while let Some(&(lv, f)) = plan.targets.get(next) {
                        if lv + h > z {
                            break;
                        }
                        t.take(lv, f);
                        next += 1;
                        if plan.breakeven {
                            stop = stop.max(e.px);
                        }
                        if t.left <= 1e-12 {
                            return out(&t, j, mfe.max(lv + h - e.px));
                        }
                    }
                    mfe = mfe.max(z - e.px);
                    ext = ext.max(z);
                } else {
                    let eff = plan.trail.map_or(stop, |k| stop.max(ext - k));
                    if z <= eff + h && cur > eff + h {
                        t.take(eff - slip, 1.0);
                        return out(&t, j, mfe);
                    }
                }
                cur = z;
                g += 1;
            }
            if j == last {
                t.take(p[3] - h - slip, 1.0);
                return out(&t, j, mfe);
            }
        }
        None
    }

    /// Initial stop for rule `kind` (long space), and whether it fell back to ATR 1.5×.
    fn stop(&self, kind: usize, d: f64, s: usize, e: f64) -> (f64, bool) {
        let atr = self.atr[s];
        let fallback = (e - 1.5 * atr, true);
        let valid = |v: f64| if v < e && v.is_finite() { (v, false) } else { fallback };
        match kind {
            0 => valid(e - 0.01 * e.abs()),
            1 => valid(e - 1.5 * atr),
            2 => valid((s.saturating_sub(9)..=s).map(|j| self.lo(j, d)).fold(f64::MAX, f64::min) - self.tick),
            3 => {
                // most recent pivot low (3 bars each side) confirmed by the signal bar, below the entry
                let piv = (s.saturating_sub(100).max(3)..=s.saturating_sub(3)).rev().find(|&j| {
                    let v = self.lo(j, d);
                    v < e && (j - 3..j).all(|k| self.lo(k, d) > v) && (j + 1..=j + 3).all(|k| self.lo(k, d) >= v)
                });
                piv.map_or(fallback, |j| valid(self.lo(j, d) - self.tick))
            }
            _ => valid(e - 2.5 * self.sd[s]),
        }
    }

    /// Exit plan for target rule `kind`, and whether it fell back to 2R.
    fn plan(&self, kind: usize, d: f64, s: usize, e: f64, stop: f64) -> (Plan, bool) {
        let risk = e - stop;
        let one = |lv: f64| Plan { stop, targets: vec![(lv, 1.0)], trail: None, breakeven: false };
        match kind {
            0..=2 => (one(e + (kind as f64 + 1.0) * risk), false),
            3 => {
                let hh = (s.saturating_sub(19)..=s).map(|j| self.hi(j, d)).fold(f64::MIN, f64::max);
                if hh > e + 0.25 * risk { (one(hh), false) } else { (one(e + 2.0 * risk), true) }
            }
            4 => (one(e + 3.0 * self.atr[s]), false),
            5 => (Plan { stop, targets: vec![], trail: Some(3.0 * self.atr[s]), breakeven: false }, false),
            _ => (Plan { stop, targets: vec![(e + risk, 0.5), (e + 3.0 * risk, 0.5)], trail: None, breakeven: true }, false),
        }
    }

    /// Fill for entry rule `kind` after signal bar `s`, waiting at most `w` bars.
    fn entry(&self, kind: usize, d: f64, s: usize, w: usize) -> Option<Entry> {
        let n = self.bars.len();
        let end = (s + w).min(n - 1);
        match kind {
            0 => self.market(s + 1, d),
            1 => self.resting(d, self.close(s, d) - 0.5 * self.atr[s], false, s + 1, end),
            2 => (s + 1..end).find(|&c| self.close(c, d) > self.hi(s, d)).and_then(|c| self.market(c + 1, d)),
            3 => {
                let lvl = (s.saturating_sub(9)..=s).map(|j| self.hi(j, d)).fold(f64::MIN, f64::max) + self.tick;
                self.resting(d, lvl, true, s + 1, end)
            }
            4 => (s.max(2)..=end).find(|&j| self.lo(j, d) > self.hi(j - 2, d)).and_then(|j| self.resting(d, self.hi(j - 2, d), false, j + 1, (j + w).min(n - 1))),
            _ => (s.max(10) + 1..=end)
                .find(|&j| {
                    let m = (j - 10..j).map(|k| self.lo(k, d)).fold(f64::MAX, f64::min);
                    self.lo(j, d) < m && self.close(j, d) > m
                })
                .and_then(|j| self.market(j + 1, d)),
        }
    }
}

struct Tally {
    left: f64,
    gross: f64,
    comm: f64,
    rate: f64,
    entry: f64,
}

impl Tally {
    fn take(&mut self, px: f64, frac: f64) {
        let q = frac.min(self.left);
        self.gross += q * (px - self.entry);
        self.comm += self.rate * q * px.abs();
        self.left -= q;
    }
}

fn stats(entry: &'static str, stop: &'static str, target: &'static str, signals: usize, outs: &[Outcome], fallbacks: usize) -> Row {
    let n = outs.len();
    let (mut cum, mut peak, mut dd, mut gp, mut gl) = (0.0_f64, 0.0_f64, 0.0_f64, 0.0, 0.0);
    for o in outs {
        cum += o.r;
        peak = peak.max(cum);
        dd = dd.max(peak - cum);
        if o.r > 0.0 { gp += o.r } else { gl -= o.r }
    }
    let per = |x: f64| if n > 0 { x / n as f64 } else { 0.0 };
    Row {
        entry,
        stop,
        target,
        signals,
        filled: n,
        win_rate: per(outs.iter().filter(|o| o.r > 0.0).count() as f64 * 100.0),
        avg_r: per(cum),
        total_r: cum,
        profit_factor: (gl > 0.0).then(|| gp / gl),
        max_dd_r: dd,
        avg_bars: per(outs.iter().map(|o| o.bars as f64).sum()),
        fallbacks,
    }
}

pub fn run(bars: &[Bar], trades: &[Trade], s: &Settings, req: &LabRequest) -> Result<LabOut, String> {
    let n = bars.len();
    if n < 30 {
        return Err("not enough bars".into());
    }
    let (mut atr, mut sd) = (Atr::new(14), Stdev::new(20));
    let mut lab = Lab { bars, atr: vec![], sd: vec![], h: s.spread / 2.0, slip: s.slippage_ticks * s.mintick, comm: s.commission_pct / 100.0, tick: s.mintick };
    for (k, b) in bars.iter().enumerate() {
        lab.atr.push(atr.next(b.high, b.low, b.close));
        lab.sd.push(sd.next(if k == 0 { f64::NAN } else { b.close - bars[k - 1].close }));
    }
    let (window, horizon) = (req.window.clamp(1, 500), req.horizon.clamp(1, 20_000));
    // one signal per entry order (partial exits split a trade but share its signal)
    let mut signals: Vec<(usize, f64)> = trades.iter().map(|t| (t.signal_bar, if t.direction == "Long" { 1.0 } else { -1.0 })).collect();
    signals.dedup();
    signals.retain(|&(k, _)| k + 1 < n && lab.atr[k].is_finite() && lab.sd[k].is_finite());
    let mut rows = vec![];
    for (ei, en) in ENTRIES.iter().enumerate() {
        let fills: Vec<(usize, f64, Entry)> = signals.iter().filter_map(|&(k, d)| lab.entry(ei, d, k, window).map(|e| (k, d, e))).collect();
        for (si, sn) in STOPS.iter().enumerate() {
            for (ti, tn) in TARGETS.iter().enumerate() {
                let mut fb = 0;
                let outs: Vec<Outcome> = fills
                    .iter()
                    .filter_map(|&(k, d, e)| {
                        let (stop, f1) = lab.stop(si, d, k, e.px);
                        let (plan, f2) = lab.plan(ti, d, k, e.px, stop);
                        fb += (f1 || f2) as usize;
                        lab.manage(d, e, &plan, horizon)
                    })
                    .collect();
                rows.push(stats(en, sn, tn, signals.len(), &outs, fb));
            }
        }
    }
    Ok(LabOut { signals: signals.len(), rows, efficiency: efficiency(&lab, trades, s, horizon) })
}

fn efficiency(lab: &Lab, trades: &[Trade], s: &Settings, horizon: usize) -> Option<Efficiency> {
    let n = lab.bars.len();
    // partial exits of one entry form one position
    let mut groups: Vec<Vec<&Trade>> = vec![];
    for t in trades.iter().filter(|t| t.exit_reason != "Open") {
        match groups.iter_mut().find(|g| g[0].entry_time == t.entry_time && g[0].entry_signal == t.entry_signal && g[0].direction == t.direction) {
            Some(g) => g.push(t),
            None => groups.push(vec![t]),
        }
    }
    let with_stops = groups.iter().filter(|g| g[0].init_stop.is_some()).count();
    let own = with_stops * 2 >= groups.len().max(1);
    let schemes_def: [(&str, Vec<(f64, f64)>); 4] = [
        ("100% at 2R", vec![(2.0, 1.0)]),
        ("50% at 1R + 50% at 2R", vec![(1.0, 0.5), (2.0, 0.5)]),
        ("⅓ at 1R, ⅓ at 2R, ⅓ at 3R", vec![(1.0, 1.0 / 3.0), (2.0, 1.0 / 3.0), (3.0, 1.0 / 3.0)]),
        ("25% at 1R, 50% at 2R, 25% at 3R", vec![(1.0, 0.25), (2.0, 0.5), (3.0, 0.25)]),
    ];
    let (mut mfes, mut actual, mut captured) = (vec![], vec![], vec![]);
    let mut tp: Vec<(Vec<f64>, usize)> = vec![(vec![], 0); TP_LEVELS.len()];
    let mut schemes: Vec<Vec<f64>> = vec![vec![]; schemes_def.len()];
    for g in &groups {
        let t = g[0];
        if t.entry_bar >= n {
            continue;
        }
        let d = if t.direction == "Long" { 1.0 } else { -1.0 };
        let e_px = d * t.entry_price;
        let stop = match t.init_stop.filter(|_| own) {
            Some(st) if d * st < e_px => d * st,
            _ => e_px - 1.5 * lab.atr[t.signal_bar.min(n - 1)],
        };
        if !(stop < e_px) {
            continue;
        }
        let p = lab.pts(t.entry_bar, d);
        // filled on the signal bar's close (process_orders_on_close) or at a later bar's open
        let pos = if t.entry_bar == t.signal_bar { Pos { bar: t.entry_bar, seg: 3, at: p[3] } } else { Pos { bar: t.entry_bar, seg: 0, at: p[0] } };
        let e = Entry { pos, px: e_px };
        let risk = e_px - stop;
        let plan = |targets: Vec<(f64, f64)>| Plan { stop, targets, trail: None, breakeven: false };
        let Some(free) = lab.manage(d, e, &plan(vec![]), horizon) else { continue };
        mfes.push(free.mfe_r);
        for (k, lv) in TP_LEVELS.iter().enumerate() {
            if let Some(o) = lab.manage(d, e, &plan(vec![(e_px + lv * risk, 1.0)]), horizon) {
                tp[k].0.push(o.r);
                tp[k].1 += (free.mfe_r >= *lv) as usize;
            }
        }
        for (k, (_, sc)) in schemes_def.iter().enumerate() {
            if let Some(o) = lab.manage(d, e, &plan(sc.iter().map(|(r, f)| (e_px + r * risk, *f)).collect()), horizon) {
                schemes[k].push(o.r);
            }
        }
        let qty: f64 = g.iter().map(|t| t.qty).sum();
        let r = g.iter().map(|t| t.pnl).sum::<f64>() / (risk * qty * s.pointvalue);
        actual.push(r);
        if r > 0.0 && free.mfe_r > 0.0 {
            captured.push((r / free.mfe_r).min(1.0));
        }
    }
    if mfes.is_empty() {
        return None;
    }
    let mean = |v: &[f64]| v.iter().sum::<f64>() / v.len().max(1) as f64;
    let edges = [(f64::MIN, 0.5, "< 0.5R"), (0.5, 1.0, "0.5–1R"), (1.0, 2.0, "1–2R"), (2.0, 3.0, "2–3R"), (3.0, 5.0, "3–5R"), (5.0, f64::MAX, "5R+")];
    Some(Efficiency {
        trades: mfes.len(),
        basis: if own { "the strategy's own stops".into() } else { "ATR 1.5× stops (most trades had no stop order)".into() },
        mfe_hist: edges.iter().map(|(a, b, l)| (l.to_string(), mfes.iter().filter(|m| **m >= *a && **m < *b).count())).collect(),
        tp: TP_LEVELS.iter().zip(&tp).map(|(lv, (rs, hits))| TpLevel { r: *lv, hit_rate: *hits as f64 / rs.len().max(1) as f64 * 100.0, expectancy: mean(rs) }).collect(),
        schemes: schemes_def.iter().zip(&schemes).map(|((name, _), rs)| Scheme { name: name.to_string(), expectancy: mean(rs) }).collect(),
        actual_avg_r: mean(&actual),
        captured: (!captured.is_empty()).then(|| mean(&captured)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bar(o: f64, h: f64, l: f64, c: f64) -> Bar {
        Bar { time: 0, open: o, high: h, low: l, close: c, ..Default::default() }
    }
    fn lab(bars: &[Bar]) -> Lab<'_> {
        Lab { bars, atr: vec![1.0; bars.len()], sd: vec![1.0; bars.len()], h: 0.0, slip: 0.0, comm: 0.0, tick: 0.01 }
    }
    fn plan(stop: f64, targets: Vec<(f64, f64)>, breakeven: bool) -> Plan {
        Plan { stop, targets, trail: None, breakeven }
    }

    #[test]
    fn stop_target_and_gap_follow_the_path() {
        // long at 100, stop 99, target 102: the dip to 99.5 comes first, then 103 -> +2R
        let bars = [bar(100., 100., 100., 100.), bar(100., 103., 99.5, 102.), bar(102., 102., 102., 102.)];
        let l = lab(&bars);
        let o = l.manage(1.0, l.market(1, 1.0).unwrap(), &plan(99.0, vec![(102.0, 1.0)], false), 10).unwrap();
        assert!((o.r - 2.0).abs() < 1e-9);
        // short on the same bars (negated space): stop 101, target 98 -> -1R once price passes 101
        let o = l.manage(-1.0, l.market(1, -1.0).unwrap(), &plan(-101.0, vec![(-98.0, 1.0)], false), 10).unwrap();
        assert!((o.r + 1.0).abs() < 1e-9);
        // a gap through the stop fills at the open
        let bars = [bar(100., 100., 100., 100.), bar(100., 100.5, 99.8, 100.), bar(97., 98., 96., 97.)];
        let l = lab(&bars);
        let o = l.manage(1.0, l.market(1, 1.0).unwrap(), &plan(99.0, vec![], false), 10).unwrap();
        assert!((o.r + 3.0).abs() < 1e-9);
    }

    #[test]
    fn partial_then_breakeven() {
        // half at 1R (101), stop moves to 100, price falls back -> 0.5R; ran to +1.5R first
        let bars = [bar(100., 100., 100., 100.), bar(100., 101.5, 100., 101.), bar(101., 101., 99.5, 99.5)];
        let l = lab(&bars);
        let o = l.manage(1.0, l.market(1, 1.0).unwrap(), &plan(99.0, vec![(101.0, 0.5), (103.0, 0.5)], true), 10).unwrap();
        assert!((o.r - 0.5).abs() < 1e-9, "{o:?}");
        assert!((o.mfe_r - 1.5).abs() < 1e-9);
    }

    #[test]
    fn limit_entry_fills_at_its_price_and_waits_for_the_ask() {
        let bars = [bar(100., 100., 100., 100.), bar(100., 100.2, 98., 99.), bar(99., 99., 99., 99.)];
        let mut l = lab(&bars);
        let e = l.resting(1.0, 98.5, false, 1, 2).unwrap();
        assert_eq!((e.pos.bar, e.px), (1, 98.5));
        l.h = 0.25;
        assert_eq!(l.resting(1.0, 98.5, false, 1, 2).unwrap().pos.at, 98.25);
    }
}
