//! Edge discovery: searches combinations of up to 3 entry conditions (session, trend, volatility,
//! patterns, ...) for subsets of the strategy's trades whose expectancy differs from the other trades
//! (Welch t of the subset's R against the rest), with protections against data mining:
//! - discovery uses only the earlier trades (in-sample); the later ones are never seen by the search
//! - every combination tried counts: a Westfall–Young max-T permutation test (the R multiples are
//!   shuffled across in-sample trades and the whole search re-run) gives each pattern a p-value
//!   adjusted for the full search, i.e. how often pure luck finds something at least as strong
//! - a pattern is "validated" only if that adjusted p < 0.05 AND it holds on the unseen trades
use crate::analysis::par_map;
use crate::engine::Trade;
use crate::features::Features;
use crate::rng::Rng;
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct EdgeRequest {
    /// share of trades (by entry time) used for discovery
    pub split: f64,
    pub max_conditions: usize,
    pub min_trades: usize,
    pub permutations: usize,
    #[serde(default)]
    pub seed: u64,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    pub trades: usize,
    pub avg_r: f64,
    pub win_rate: f64,
    pub profit_factor: Option<f64>,
    pub t: f64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Edge {
    pub conditions: Vec<String>,
    pub is: Sample,
    pub oos: Sample,
    /// average R of the trades outside the pattern (in-sample / out-of-sample)
    pub is_rest: f64,
    pub oos_rest: f64,
    /// Welch t of the pattern's R against the rest, in-sample
    pub t: f64,
    /// two-sided p of that difference alone (no correction: misleading after a search)
    pub raw_p: f64,
    /// p adjusted for every combination searched (max-T permutation test)
    pub adjusted_p: f64,
    /// "validated" | "failed out-of-sample" | "not significant"
    pub verdict: &'static str,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct EdgeOut {
    pub baseline_is: Sample,
    pub baseline_oos: Sample,
    pub split_time: i64,
    pub conditions: usize,
    pub hypotheses: usize,
    pub permutations: usize,
    /// |t| that pure luck reaches in 5% of searches: patterns need more than this
    pub t_threshold: f64,
    pub positive: Vec<Edge>,
    pub negative: Vec<Edge>,
}

struct Cond {
    family: &'static str,
    label: String,
    test: Box<dyn Fn(&Trade, &Features) -> bool + Sync>,
}

fn conditions(entry_signals: &[String]) -> Vec<Cond> {
    let mut out: Vec<Cond> = vec![];
    let mut add = |family: &'static str, label: &str, test: Box<dyn Fn(&Trade, &Features) -> bool + Sync>| out.push(Cond { family, label: label.into(), test });
    add("Direction", "Long", Box::new(|t, _| t.direction == "Long"));
    add("Direction", "Short", Box::new(|t, _| t.direction == "Short"));
    for s in ["Asia", "London", "London/NY overlap", "New York", "Off-hours"] {
        add("Session", &format!("{s} session"), Box::new(move |_, f| f.session == s));
    }
    add("Session", "London or overlap", Box::new(|_, f| f.session == "London" || f.session == "London/NY overlap"));
    add("Session", "New York or overlap", Box::new(|_, f| f.session == "New York" || f.session == "London/NY overlap"));
    for s in ["Strong uptrend", "Weak uptrend", "Range", "Weak downtrend", "Strong downtrend"] {
        add("Trend", s, Box::new(move |_, f| f.trend == s));
    }
    add("Trend", "Trending with the trade (ADX ≥ 20, DI agrees)", Box::new(|t, f| f.trend != "Range" && f.trend.ends_with("uptrend") == (t.direction == "Long")));
    for (v, label) in [("Very low", "Very low volatility"), ("Low", "Low volatility"), ("Normal", "Normal volatility"), ("High", "High volatility"), ("Extreme", "Extreme volatility")] {
        add("Volatility", label, Box::new(move |_, f| f.volatility == v));
    }
    add("ATR percentile", "ATR percentile ≥ 65", Box::new(|_, f| f.atr_rank >= 65.0));
    add("ATR percentile", "ATR percentile ≤ 35", Box::new(|_, f| f.atr_rank <= 35.0));
    for (k, d) in ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"].iter().enumerate() {
        add("Day", d, Box::new(move |_, f| f.weekday == k as u32));
    }
    add("HTF", "HTF trend aligned", Box::new(|t, f| f.htf != "Unknown" && (f.htf == "Up") == (t.direction == "Long")));
    add("HTF", "HTF trend against", Box::new(|t, f| f.htf != "Unknown" && (f.htf == "Up") != (t.direction == "Long")));
    add("ADX", "ADX ≥ 25", Box::new(|_, f| f.adx >= 25.0));
    add("ADX", "ADX < 20", Box::new(|_, f| f.adx < 20.0));
    add("Efficiency", "Efficiency ratio ≥ 0.4", Box::new(|_, f| f.er >= 0.4));
    add("Efficiency", "Efficiency ratio < 0.2", Box::new(|_, f| f.er < 0.2));
    add("Chop", "Choppiness > 61.8", Box::new(|_, f| f.chop > 61.8));
    add("Chop", "Choppiness < 38.2", Box::new(|_, f| f.chop < 38.2));
    add("Volume", "Volume percentile ≥ 65", Box::new(|_, f| f.vol_rank.is_some_and(|v| v >= 65.0)));
    add("Volume", "Volume percentile ≤ 35", Box::new(|_, f| f.vol_rank.is_some_and(|v| v <= 35.0)));
    add("VWAP", "Extended from VWAP (> 0.25 ATR with the trade)", Box::new(|_, f| f.vwap_dist.is_some_and(|v| v > 0.25)));
    add("VWAP", "Against VWAP (< −0.25 ATR)", Box::new(|_, f| f.vwap_dist.is_some_and(|v| v < -0.25)));
    add("Sweep", "Liquidity sweep", Box::new(|_, f| f.sweep));
    add("Sweep", "No liquidity sweep", Box::new(|_, f| !f.sweep));
    add("BOS", "Break of structure", Box::new(|_, f| f.bos));
    add("BOS", "No break of structure", Box::new(|_, f| !f.bos));
    add("FVG", "Fair value gap", Box::new(|_, f| f.fvg));
    if entry_signals.len() > 1 {
        for s in entry_signals {
            let s2 = s.clone();
            add("Setup", &format!("Setup “{s}”"), Box::new(move |t, _| t.entry_signal == s2));
        }
    }
    out
}

/// Regularized incomplete beta I_x(a, b) (Numerical Recipes continued fraction).
fn betai(a: f64, b: f64, x: f64) -> f64 {
    if x <= 0.0 {
        return 0.0;
    }
    if x >= 1.0 {
        return 1.0;
    }
    let ln_gamma = |z: f64| {
        // Lanczos
        let c = [76.180_091_729_471_46, -86.505_320_329_416_77, 24.014_098_240_830_91, -1.231_739_572_450_155, 0.001_208_650_973_866_179, -0.000_005_395_239_384_953];
        let mut y = z;
        let tmp = z + 5.5 - (z + 0.5) * (z + 5.5).ln();
        let mut ser = 1.000_000_000_190_015;
        for ci in c {
            y += 1.0;
            ser += ci / y;
        }
        -tmp + (2.506_628_274_631_000_5 * ser / z).ln()
    };
    let bt = (ln_gamma(a + b) - ln_gamma(a) - ln_gamma(b) + a * x.ln() + b * (1.0 - x).ln()).exp();
    let cf = |a: f64, b: f64, x: f64| {
        let (qab, qap, qam) = (a + b, a + 1.0, a - 1.0);
        let (mut c, mut d) = (1.0, 1.0 - qab * x / qap);
        d = if d.abs() < 1e-300 { 1e-300 } else { d };
        d = 1.0 / d;
        let mut h = d;
        for m in 1..300 {
            let m = m as f64;
            let m2 = 2.0 * m;
            let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
            d = 1.0 + aa * d;
            d = if d.abs() < 1e-300 { 1e-300 } else { d };
            c = 1.0 + aa / c;
            c = if c.abs() < 1e-300 { 1e-300 } else { c };
            d = 1.0 / d;
            h *= d * c;
            let aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
            d = 1.0 + aa * d;
            d = if d.abs() < 1e-300 { 1e-300 } else { d };
            c = 1.0 + aa / c;
            c = if c.abs() < 1e-300 { 1e-300 } else { c };
            d = 1.0 / d;
            let del = d * c;
            h *= del;
            if (del - 1.0).abs() < 3e-14 {
                break;
            }
        }
        h
    };
    if x < (a + 1.0) / (a + b + 2.0) {
        bt * cf(a, b, x) / a
    } else {
        1.0 - bt * cf(b, a, 1.0 - x) / b
    }
}

/// One-sided p-value P(T >= t) for Student's t with `df` degrees of freedom.
pub fn t_sf(t: f64, df: f64) -> f64 {
    if !t.is_finite() || df <= 0.0 {
        return f64::NAN;
    }
    let tail = 0.5 * betai(df / 2.0, 0.5, df / (df + t * t));
    if t > 0.0 { tail } else { 1.0 - tail }
}

fn sample(rs: &[f64]) -> Sample {
    let n = rs.len();
    if n == 0 {
        return Sample::default();
    }
    let mean = rs.iter().sum::<f64>() / n as f64;
    let sd = if n > 1 { (rs.iter().map(|r| (r - mean).powi(2)).sum::<f64>() / (n - 1) as f64).sqrt() } else { f64::NAN };
    let (gp, gl): (f64, f64) = (rs.iter().filter(|r| **r > 0.0).sum(), -rs.iter().filter(|r| **r < 0.0).sum::<f64>());
    Sample {
        trades: n,
        avg_r: mean,
        win_rate: rs.iter().filter(|r| **r > 0.0).count() as f64 / n as f64 * 100.0,
        profit_factor: (gl > 0.0).then(|| gp / gl),
        t: if sd > 0.0 { mean / (sd / (n as f64).sqrt()) } else { f64::NAN },
    }
}

type Bits = Vec<u64>;

fn bits(mask: impl Iterator<Item = bool>, n: usize) -> Bits {
    let mut b = vec![0u64; n.div_ceil(64)];
    for (k, on) in mask.enumerate() {
        if on {
            b[k / 64] |= 1 << (k % 64);
        }
    }
    b
}

/// Welch t of `rs` over the set bits against the other trades (`tot` = count, sum, sum of squares
/// of all of them). None when either side has fewer than `min` trades or no variance.
fn t_of(set: &Bits, rs: &[f64], tot: (usize, f64, f64), min: usize) -> Option<f64> {
    welch(set, rs, tot, min).map(|w| w.0)
}

/// (t, Welch–Satterthwaite degrees of freedom).
fn welch(set: &Bits, rs: &[f64], tot: (usize, f64, f64), min: usize) -> Option<(f64, f64)> {
    let (mut n, mut s, mut s2) = (0usize, 0.0, 0.0);
    for (w, &word) in set.iter().enumerate() {
        let mut x = word;
        while x != 0 {
            let r = rs[w * 64 + x.trailing_zeros() as usize];
            n += 1;
            s += r;
            s2 += r * r;
            x &= x - 1;
        }
    }
    let (n0, s0, q0) = (tot.0 - n, tot.1 - s, tot.2 - s2);
    if n < min || n0 < min {
        return None;
    }
    let side = |n: usize, s: f64, q: f64| {
        let m = s / n as f64;
        (m, ((q - s * m) / (n as f64 - 1.0)).max(0.0) / n as f64)
    };
    let ((m1, v1), (m0, v0)) = (side(n, s, s2), side(n0, s0, q0));
    let se2 = v1 + v0;
    if se2 <= 0.0 {
        return None;
    }
    let df = se2 * se2 / (v1 * v1 / (n as f64 - 1.0) + v0 * v0 / (n0 as f64 - 1.0));
    Some(((m1 - m0) / se2.sqrt(), df))
}

fn totals(rs: &[f64]) -> (usize, f64, f64) {
    (rs.len(), rs.iter().sum(), rs.iter().map(|r| r * r).sum())
}

pub fn run(trades: &[Trade], features: &[Features], req: &EdgeRequest) -> Result<EdgeOut, String> {
    let rows: Vec<(&Trade, &Features, f64)> = trades.iter().zip(features).filter(|(t, _)| t.exit_reason != "Open").filter_map(|(t, f)| Some((t, f, f.r?))).collect();
    let mut rows = rows;
    rows.sort_by_key(|r| r.0.entry_time);
    if rows.len() < 40 {
        return Err(format!("edge discovery needs at least 40 closed trades (this run has {})", rows.len()));
    }
    let n_is = ((rows.len() as f64 * req.split.clamp(0.3, 0.9)) as usize).clamp(20, rows.len() - 10);
    let (is, oos) = rows.split_at(n_is);
    let split_time = oos[0].0.entry_time;
    let min = req.min_trades.max(10);
    let mut signals: Vec<String> = rows.iter().map(|r| r.0.entry_signal.clone()).collect();
    signals.sort();
    signals.dedup();
    let conds: Vec<Cond> = conditions(&signals)
        .into_iter()
        .filter(|c| {
            let k = is.iter().filter(|r| (c.test)(r.0, r.1)).count();
            k >= min && is.len() - k >= min
        })
        .collect();
    let is_bits: Vec<Bits> = conds.iter().map(|c| bits(is.iter().map(|r| (c.test)(r.0, r.1)), is.len())).collect();
    // every combination of 1..=max conditions from different families
    let mut combos: Vec<Vec<usize>> = vec![];
    let depth = req.max_conditions.clamp(1, 3);
    let n = conds.len();
    for a in 0..n {
        combos.push(vec![a]);
        for b in a + 1..n {
            if depth < 2 || conds[a].family == conds[b].family {
                continue;
            }
            combos.push(vec![a, b]);
            for c in b + 1..n {
                if depth < 3 || conds[c].family == conds[a].family || conds[c].family == conds[b].family {
                    continue;
                }
                combos.push(vec![a, b, c]);
            }
        }
    }
    let and = |combo: &[usize], src: &[Bits]| -> Bits {
        let mut acc = src[combo[0]].clone();
        for &k in &combo[1..] {
            for (x, y) in acc.iter_mut().zip(&src[k]) {
                *x &= y;
            }
        }
        acc
    };
    let masks: Vec<Bits> = combos.iter().map(|c| and(c, &is_bits)).collect();
    let rs: Vec<f64> = is.iter().map(|r| r.2).collect();
    let tot = totals(&rs);
    let ts: Vec<Option<f64>> = masks.iter().map(|m| t_of(m, &rs, tot, min)).collect();
    let tested = ts.iter().filter(|t| t.is_some()).count();
    if tested == 0 {
        return Err(format!("no pattern has {min}+ in-sample trades both inside and outside it ({} in-sample trades): lower the minimum or use more history", is.len()));
    }
    // max-|T| null: shuffle R across in-sample trades, redo the whole search
    let perms = req.permutations.clamp(20, 5_000);
    let mut null: Vec<f64> = par_map(perms, |p| {
        let mut rng = Rng(req.seed ^ (p as u64 + 1).wrapping_mul(0x2545_F491_4F6C_DD1D));
        let mut shuffled = rs.clone();
        for k in (1..shuffled.len()).rev() {
            shuffled.swap(k, rng.below(k + 1));
        }
        masks.iter().filter_map(|m| t_of(m, &shuffled, tot, min)).map(f64::abs).fold(0.0, f64::max)
    });
    null.sort_by(f64::total_cmp);
    let t_threshold = crate::analysis::percentile(&null, 0.95);
    let adjusted = |t: f64| (1 + null.iter().filter(|x| **x >= t.abs()).count()) as f64 / (1 + perms) as f64;

    let describe = |k: usize, t: f64| -> Edge {
        let combo = &combos[k];
        let split = |set: &[(&Trade, &Features, f64)]| -> (Vec<f64>, Vec<f64>) {
            let (a, b): (Vec<&(&Trade, &Features, f64)>, Vec<_>) = set.iter().partition(|r| combo.iter().all(|&c| (conds[c].test)(r.0, r.1)));
            (a.iter().map(|r| r.2).collect(), b.iter().map(|r| r.2).collect())
        };
        let ((i_in, i_out), (o_in, o_out)) = (split(is), split(oos));
        let (s_is, s_oos) = (sample(&i_in), sample(&o_in));
        let (is_rest, oos_rest) = (sample(&i_out).avg_r, sample(&o_out).avg_r);
        let adjusted_p = adjusted(t);
        let df = welch(&masks[k], &rs, tot, min).map_or(1.0, |w| w.1);
        let raw_p = 2.0 * t_sf(t.abs(), df);
        // out-of-sample: enough trades, the difference keeps its sign, and a "positive" pattern still makes money
        let holds = s_oos.trades >= (min / 2).max(5) && (s_oos.avg_r > oos_rest) == (t > 0.0) && (t < 0.0 || s_oos.avg_r > 0.0);
        Edge {
            conditions: combo.iter().map(|&c| conds[c].label.clone()).collect(),
            is: s_is,
            oos: s_oos,
            is_rest,
            oos_rest,
            t,
            raw_p,
            adjusted_p,
            verdict: match (adjusted_p < 0.05, holds) {
                (true, true) => "validated",
                (true, false) => "failed out-of-sample",
                _ => "not significant",
            },
        }
    };
    let mut order: Vec<usize> = (0..combos.len()).filter(|&k| ts[k].is_some()).collect();
    order.sort_by(|&a, &b| ts[b].unwrap().total_cmp(&ts[a].unwrap()));
    // drop near-duplicates: a combination that adds a condition without changing the trade set
    let pick = |ks: Vec<usize>| -> Vec<Edge> {
        let mut seen: Vec<&Bits> = vec![];
        let mut out = vec![];
        for k in ks {
            if seen.iter().any(|m| **m == masks[k]) {
                continue;
            }
            seen.push(&masks[k]);
            out.push(describe(k, ts[k].unwrap()));
            if out.len() == 30 {
                break;
            }
        }
        out
    };
    let positive = pick(order.iter().copied().filter(|&k| ts[k].unwrap() > 0.0).collect());
    let negative = pick(order.iter().rev().copied().filter(|&k| ts[k].unwrap() < 0.0).take(200).collect());
    Ok(EdgeOut {
        baseline_is: sample(&rs),
        baseline_oos: sample(&oos.iter().map(|r| r.2).collect::<Vec<_>>()),
        split_time,
        conditions: conds.len(),
        hypotheses: tested,
        permutations: perms,
        t_threshold,
        positive,
        negative,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn student_t_tail_matches_tables() {
        // t = 2.086, df = 20 -> two-sided 0.05
        assert!((t_sf(2.086, 20.0) - 0.025).abs() < 2e-4);
        // t = 1.645 with huge df -> normal 0.05
        assert!((t_sf(1.645, 1e6) - 0.05).abs() < 2e-4);
        assert!((t_sf(0.0, 10.0) - 0.5).abs() < 1e-12);
    }

    #[test]
    fn welch_t_against_the_rest() {
        let rs = vec![1.0, -1.0, 2.0, 0.5, -0.5, 0.0];
        let m = bits([true, false, true, true, false, false].into_iter(), 6);
        let (a, b) = ([1.0, 2.0, 0.5], [-1.0, -0.5, 0.0]);
        let mv = |x: &[f64]| {
            let m = x.iter().sum::<f64>() / 3.0;
            (m, x.iter().map(|v| (v - m).powi(2)).sum::<f64>() / 2.0)
        };
        let ((ma, va), (mb, vb)) = (mv(&a), mv(&b));
        let t = t_of(&m, &rs, totals(&rs), 3).unwrap();
        assert!((t - (ma - mb) / (va / 3.0 + vb / 3.0).sqrt()).abs() < 1e-12);
        assert!(t_of(&m, &rs, totals(&rs), 4).is_none()); // both sides need the minimum
    }

    #[test]
    fn a_planted_edge_is_found_and_luck_threshold_is_sane() {
        // 400 trades: R is pure noise except Mondays, which are +1R better
        let mut rng = Rng(3);
        let mut trades = vec![];
        let mut feats = vec![];
        for k in 0..400usize {
            let day = (k % 5) as u32;
            let r = rng.gauss() + if day == 0 { 1.0 } else { 0.0 };
            trades.push(Trade {
                id: k,
                entry_bar: k,
                exit_bar: k + 1,
                direction: if k % 2 == 0 { "Long" } else { "Short" },
                entry_signal: "S".into(),
                exit_signal: String::new(),
                entry_time: k as i64 * 3600,
                exit_time: k as i64 * 3600 + 60,
                entry_price: 1.0,
                exit_price: 1.0,
                qty: 1.0,
                pnl: r,
                pnl_pct: 0.0,
                commission: 0.0,
                exit_reason: "TP",
                signal_bar: k,
                mfe: 0.0,
                mae: 0.0,
                init_stop: None,
                init_target: None,
                costs: 0.0,
                swap: 0.0,
                ambiguous: false,
                magnified: false,
            });
            feats.push(Features {
                r: Some(r),
                r_from_stop: true,
                mfe_r: None,
                mae_r: None,
                bars_held: 1,
                atr: 1.0,
                atr_rank: (k * 37 % 100) as f64,
                vol_rank: None,
                adx: (k * 53 % 50) as f64,
                er: (k * 11 % 10) as f64 / 10.0,
                chop: 50.0,
                vwap_dist: None,
                htf: if k % 3 == 0 { "Up" } else { "Down" },
                sweep: k % 7 == 0,
                bos: k % 4 == 0,
                fvg: false,
                trend: "Range",
                volatility: "Normal",
                session: ["Asia", "London", "New York"][k % 3],
                weekday: day,
                hour: 0,
            });
        }
        let out = run(&trades, &feats, &EdgeRequest { split: 0.7, max_conditions: 2, min_trades: 20, permutations: 200, seed: 1 }).unwrap();
        // for a few hundred tests, luck reaches |t| of roughly 3-4, not 8
        assert!(out.t_threshold > 2.5 && out.t_threshold < 4.5, "{}", out.t_threshold);
        let top = &out.positive[0];
        assert!(top.conditions.iter().any(|c| c == "Monday"), "{:?}", top.conditions);
        assert_eq!(top.verdict, "validated");
    }
}
