//! Per-trade context for regime analysis and trade forensics. Indicators are read on the signal bar's
//! close (what the strategy knew when it decided); session and weekday at the entry fill.
use crate::engine::{local, weekday, Bar, Settings, Trade};
use crate::ta::{Atr, Ema, Tr};
use serde::Serialize;

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Features {
    /// net P&L in R; R = initial stop distance when the trade had one, else the average loss
    pub r: Option<f64>,
    pub r_from_stop: bool,
    pub mfe_r: Option<f64>,
    pub mae_r: Option<f64>,
    pub bars_held: usize,
    pub atr: f64,
    /// percentile (0–100) of ATR among the last 252 bars
    pub atr_rank: f64,
    pub vol_rank: Option<f64>,
    pub adx: f64,
    /// Kaufman efficiency ratio (10): 1 = straight line, 0 = pure chop
    pub er: f64,
    /// choppiness index (14): high = range, low = trend
    pub chop: f64,
    /// (close - session VWAP) / ATR in the trade's direction: > 0 = entered extended with the move
    pub vwap_dist: Option<f64>,
    /// higher-timeframe trend (last completed HTF bar: by default the day, or the week on daily charts): close vs EMA 20
    pub htf: &'static str,
    /// price patterns in the trade's direction on the signal bar or the 2 before it:
    /// swept the 10-bar low (high for shorts) and closed back above it; closed beyond the 10-bar high
    /// (break of structure); a 3-bar fair value gap
    pub sweep: bool,
    pub bos: bool,
    pub fvg: bool,
    pub trend: &'static str,
    pub volatility: &'static str,
    pub session: &'static str,
    pub weekday: u32,
    pub hour: u32,
}

/// Percent of the previous `n` values (and this one) that are <= the current value, like ta.percentrank.
fn percent_rank(xs: &[f64], k: usize, n: usize) -> f64 {
    let lo = k.saturating_sub(n);
    let w: Vec<f64> = xs[lo..=k].iter().copied().filter(|v| v.is_finite()).collect();
    if w.len() < 20 || !xs[k].is_finite() {
        return f64::NAN;
    }
    w.iter().filter(|v| **v <= xs[k]).count() as f64 / w.len() as f64 * 100.0
}

struct Series {
    atr: Vec<f64>,
    adx: Vec<f64>,
    di: Vec<f64>,
    er: Vec<f64>,
    chop: Vec<f64>,
    vwap: Vec<f64>,
    htf: Vec<i8>,
}

/// Higher-timeframe period key of a bar: `htf` seconds (604800 = Monday-start weeks), default day (week on daily charts).
fn htf_key(b: &Bar, intraday: bool, htf: Option<i64>) -> i64 {
    let day = b.time.div_euclid(86_400);
    match htf {
        Some(604_800) => (day + 3).div_euclid(7),
        Some(p) if p > 0 => b.time.div_euclid(p),
        _ if intraday => day,
        _ => (day + 3).div_euclid(7),
    }
}

fn series(bars: &[Bar], intraday: bool, htf: Option<i64>) -> Series {
    let n = bars.len();
    let (mut atr, mut tr) = (Atr::new(14), Tr::new());
    let (mut pdm, mut mdm, mut trs, mut adx_s) = (Ema::rma(14), Ema::rma(14), Ema::rma(14), Ema::rma(14));
    let mut out = Series { atr: vec![], adx: vec![], di: vec![], er: vec![], chop: vec![], vwap: vec![], htf: vec![] };
    let mut tr_hist = vec![];
    let (mut pv, mut vv, mut day) = (0.0, 0.0, i64::MIN);
    // higher timeframe: (period key, close) of completed periods, EMA 20 over them
    let period = |b: &Bar| htf_key(b, intraday, htf);
    let (mut htf_ema, mut cur_p, mut last_close, mut htf_state) = (Ema::new(20), i64::MIN, f64::NAN, 0i8);
    for (k, b) in bars.iter().enumerate() {
        out.atr.push(atr.next(b.high, b.low, b.close));
        let t = tr.next(b.high, b.low, b.close, true);
        tr_hist.push(t);
        // ADX (Wilder, 14)
        let (dm_p, dm_m) = if k == 0 {
            (f64::NAN, f64::NAN)
        } else {
            let (up, down) = (b.high - bars[k - 1].high, bars[k - 1].low - b.low);
            (if up > down && up > 0.0 { up } else { 0.0 }, if down > up && down > 0.0 { down } else { 0.0 })
        };
        let (sp, sm, st) = (pdm.next(dm_p), mdm.next(dm_m), trs.next(if k == 0 { f64::NAN } else { t }));
        let (dip, dim) = (100.0 * sp / st, 100.0 * sm / st);
        // as ta.dmi: a zero sum counts as 0, not na
        let sum = dip + dim;
        let dx = if sum > 0.0 { 100.0 * (dip - dim).abs() / sum } else if sum == 0.0 { 0.0 } else { f64::NAN };
        out.adx.push(adx_s.next(dx));
        out.di.push(dip - dim);
        // efficiency ratio (10)
        out.er.push(if k >= 10 {
            let path: f64 = (k - 9..=k).map(|j| (bars[j].close - bars[j - 1].close).abs()).sum();
            if path > 0.0 { (b.close - bars[k - 10].close).abs() / path } else { 0.0 }
        } else {
            f64::NAN
        });
        // choppiness (14)
        out.chop.push(if k >= 14 {
            let w = &bars[k - 13..=k];
            let range = w.iter().map(|b| b.high).fold(f64::MIN, f64::max) - w.iter().map(|b| b.low).fold(f64::MAX, f64::min);
            let s: f64 = tr_hist[k - 13..=k].iter().sum();
            if range > 0.0 { 100.0 * (s / range).log10() / 14f64.log10() } else { f64::NAN }
        } else {
            f64::NAN
        });
        // session VWAP, reset each exchange day
        let d = b.time.div_euclid(86_400);
        if d != day {
            (pv, vv, day) = (0.0, 0.0, d);
        }
        let typical = (b.high + b.low + b.close) / 3.0;
        (pv, vv) = (pv + typical * b.volume, vv + b.volume);
        out.vwap.push(if intraday && vv > 0.0 { pv / vv } else { f64::NAN });
        // HTF trend from completed periods only
        let p = period(b);
        if p != cur_p {
            if last_close.is_finite() {
                let e = htf_ema.next(last_close);
                htf_state = if e.is_nan() { 0 } else if last_close > e { 1 } else { -1 };
            }
            cur_p = p;
        }
        last_close = b.close;
        out.htf.push(htf_state);
    }
    debug_assert_eq!(out.atr.len(), n);
    out
}

/// Trading session of an instant: London and New York 08:00–17:00 local (DST-aware), Asia = Tokyo 09:00–18:00.
pub fn session(utc: i64) -> &'static str {
    let london: chrono_tz::Tz = chrono_tz::Europe::London;
    let ny: chrono_tz::Tz = chrono_tz::America::New_York;
    let hour = |tz: &chrono_tz::Tz| local(utc, tz).rem_euclid(86_400) / 3600;
    let (l, n, tokyo) = ((8..17).contains(&hour(&london)), (8..17).contains(&hour(&ny)), (0..9).contains(&(utc.rem_euclid(86_400) / 3600)));
    match (l, n) {
        (true, true) => "London/NY overlap",
        (true, false) => "London",
        (false, true) => "New York",
        _ if tokyo => "Asia",
        _ => "Off-hours",
    }
}

/// (sweep, break of structure, fair value gap) in direction `d` on bar `k` or the 2 before it.
fn patterns(bars: &[Bar], k: usize, d: f64) -> (bool, bool, bool) {
    let lo = |j: usize| if d > 0.0 { bars[j].low } else { -bars[j].high };
    let hi = |j: usize| if d > 0.0 { bars[j].high } else { -bars[j].low };
    let cl = |j: usize| d * bars[j].close;
    let recent = || k.saturating_sub(2)..=k;
    let sweep = recent().any(|j| j >= 10 && {
        let m = (j - 10..j).map(lo).fold(f64::MAX, f64::min);
        lo(j) < m && cl(j) > m
    });
    let bos = recent().any(|j| j >= 10 && cl(j) > (j - 10..j).map(hi).fold(f64::MIN, f64::max));
    let fvg = recent().any(|j| j >= 2 && lo(j) > hi(j - 2));
    (sweep, bos, fvg)
}

pub fn compute(bars: &[Bar], trades: &[Trade], s: &Settings, intraday: bool, htf: Option<i64>) -> Vec<Features> {
    if bars.is_empty() {
        return vec![];
    }
    let se = series(bars, intraday, htf);
    let atr_rank: Vec<f64> = (0..bars.len()).map(|k| percent_rank(&se.atr, k, 252)).collect();
    let vols: Vec<f64> = bars.iter().map(|b| if b.volume > 0.0 { b.volume } else { f64::NAN }).collect();
    let has_vol = vols.iter().filter(|v| v.is_finite()).count() > bars.len() / 2;
    let losses: Vec<f64> = trades.iter().filter(|t| t.exit_reason != "Open" && t.pnl < 0.0).map(|t| -t.pnl).collect();
    let avg_loss = if losses.is_empty() { f64::NAN } else { losses.iter().sum::<f64>() / losses.len() as f64 };
    trades
        .iter()
        .map(|t| {
            let k = t.signal_bar.min(bars.len() - 1);
            let d = if t.direction == "Long" { 1.0 } else { -1.0 };
            let unit = t.qty * s.pointvalue;
            let risk = t.init_stop.map(|st| (t.entry_price - st).abs()).filter(|r| *r > 0.0);
            let (r, mfe_r, mae_r) = match risk {
                Some(rk) => (Some(t.pnl / (rk * unit)), Some(t.mfe / rk), Some(t.mae / rk)),
                None if avg_loss > 0.0 => (Some(t.pnl / avg_loss), Some(t.mfe * unit / avg_loss), Some(t.mae * unit / avg_loss)),
                None => (None, None, None),
            };
            let (adx, di, rank) = (se.adx[k], se.di[k], atr_rank[k]);
            let trend = match adx {
                a if !(a >= 20.0) => "Range",
                a if a < 25.0 => if di >= 0.0 { "Weak uptrend" } else { "Weak downtrend" },
                _ => if di >= 0.0 { "Strong uptrend" } else { "Strong downtrend" },
            };
            let volatility = match rank {
                r if r.is_nan() => "Unknown",
                r if r < 10.0 => "Very low",
                r if r < 35.0 => "Low",
                r if r < 65.0 => "Normal",
                r if r < 90.0 => "High",
                _ => "Extreme",
            };
            let atr = se.atr[k];
            let (sweep, bos, fvg) = patterns(bars, k, d);
            let entry_bar = bars.get(t.entry_bar).copied().unwrap_or(bars[k]);
            Features {
                r,
                r_from_stop: risk.is_some(),
                mfe_r,
                mae_r,
                bars_held: t.exit_bar.saturating_sub(t.entry_bar),
                atr,
                atr_rank: rank,
                vol_rank: if has_vol { Some(percent_rank(&vols, k, 252)).filter(|v| v.is_finite()) } else { None },
                adx,
                er: se.er[k],
                chop: se.chop[k],
                vwap_dist: Some(d * (bars[k].close - se.vwap[k]) / atr).filter(|v| v.is_finite()),
                htf: match se.htf[k] {
                    1 => "Up",
                    -1 => "Down",
                    _ => "Unknown",
                },
                sweep,
                bos,
                fvg,
                trend,
                volatility,
                session: if intraday { session(entry_bar.utc()) } else { "Daily bars" },
                weekday: weekday(entry_bar.time),
                hour: (entry_bar.time.rem_euclid(86_400) / 3600) as u32,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sessions_follow_dst() {
        // 2024-01-15 (winter): 08:30 UTC = London 08:30, NY 03:30
        assert_eq!(session(1_705_307_400), "London");
        // 13:30 UTC in winter: London 13:30 + NY 08:30
        assert_eq!(session(1_705_325_400), "London/NY overlap");
        // 2024-07-15 (summer) 07:30 UTC = London 08:30 BST
        assert_eq!(session(1_721_028_600), "London");
        // 02:00 UTC = Tokyo 11:00
        assert_eq!(session(1_705_284_000), "Asia");
        // 22:00 UTC winter = NY 17:00 -> after NY
        assert_eq!(session(1_705_356_000), "Off-hours");
    }

    #[test]
    fn patterns_are_direction_aware() {
        let flat = |c: f64| Bar { open: c, high: c + 1.0, low: c - 1.0, close: c, ..Default::default() };
        let mut bars: Vec<Bar> = (0..12).map(|_| flat(100.0)).collect();
        // bar 11 sweeps below the 10-bar low (99) and closes back above it
        bars[11] = Bar { open: 100.0, high: 100.5, low: 98.0, close: 99.5, ..Default::default() };
        assert_eq!(patterns(&bars, 11, 1.0), (true, false, false));
        assert_eq!(patterns(&bars, 11, -1.0).0, false);
        // bar 11 closes above the 10-bar high and leaves a gap over bar 9's high
        bars[11] = Bar { open: 101.5, high: 103.0, low: 101.5, close: 102.5, ..Default::default() };
        assert_eq!(patterns(&bars, 11, 1.0), (false, true, true));
    }

    #[test]
    fn percent_rank_matches_definition() {
        let xs: Vec<f64> = (0..30).map(|k| k as f64).collect();
        assert_eq!(percent_rank(&xs, 29, 252), 100.0);
        let mut ys = xs.clone();
        ys[29] = -1.0;
        assert!((percent_rank(&ys, 29, 252) - 100.0 / 30.0).abs() < 1e-9);
    }
}
