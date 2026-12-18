//! Stateful indicator primitives fed one value per bar, matching Pine's `ta.*` semantics.
//! `src/indicators.ts` mirrors these line for line; `npm test` checks the two agree.
//! na is `f64::NAN`. EMA/RMA skip na inputs and seed with the SMA of their first `len` values.
use std::collections::VecDeque;

const NA: f64 = f64::NAN;

/// Rolling window of the last `len` values. `push` returns true once it is full and na-free.
pub struct Window {
    len: usize,
    buf: VecDeque<f64>,
    nans: usize,
}

impl Window {
    pub fn new(len: usize) -> Self {
        Self { len: len.max(1), buf: VecDeque::with_capacity(len + 1), nans: 0 }
    }
    fn push(&mut self, x: f64) -> bool {
        self.nans += x.is_nan() as usize;
        self.buf.push_back(x);
        if self.buf.len() > self.len && self.buf.pop_front().is_some_and(f64::is_nan) {
            self.nans -= 1;
        }
        self.buf.len() == self.len && self.nans == 0
    }
    fn mean(&self) -> f64 {
        self.buf.iter().sum::<f64>() / self.len as f64
    }
}

pub struct Sma(Window);
impl Sma {
    pub fn new(len: usize) -> Self {
        Self(Window::new(len))
    }
    pub fn next(&mut self, x: f64) -> f64 {
        if self.0.push(x) { self.0.mean() } else { NA }
    }
}

/// EMA (alpha = 2/(len+1)) or RMA/Wilder (alpha = 1/len).
pub struct Ema {
    alpha: f64,
    seed: Sma,
    value: f64,
}
impl Ema {
    pub fn new(len: usize) -> Self {
        Self::with_alpha(len, 2.0 / (len.max(1) as f64 + 1.0))
    }
    pub fn rma(len: usize) -> Self {
        Self::with_alpha(len, 1.0 / len.max(1) as f64)
    }
    fn with_alpha(len: usize, alpha: f64) -> Self {
        Self { alpha, seed: Sma::new(len), value: NA }
    }
    pub fn next(&mut self, x: f64) -> f64 {
        if x.is_nan() {
            return NA;
        }
        self.value = if self.value.is_nan() {
            self.seed.next(x)
        } else {
            self.alpha * x + (1.0 - self.alpha) * self.value
        };
        self.value
    }
}

pub struct Wma(Window);
impl Wma {
    pub fn new(len: usize) -> Self {
        Self(Window::new(len))
    }
    pub fn next(&mut self, x: f64) -> f64 {
        if !self.0.push(x) {
            return NA;
        }
        let n = self.0.len as f64;
        let sum: f64 = self.0.buf.iter().enumerate().map(|(k, v)| v * (k + 1) as f64).sum();
        sum / (n * (n + 1.0) / 2.0)
    }
}

/// Population standard deviation, like Pine's `ta.stdev` (biased = true).
pub struct Stdev(Window);
impl Stdev {
    pub fn new(len: usize) -> Self {
        Self(Window::new(len))
    }
    pub fn next(&mut self, x: f64) -> f64 {
        if !self.0.push(x) {
            return NA;
        }
        let m = self.0.mean();
        (self.0.buf.iter().map(|v| (v - m) * (v - m)).sum::<f64>() / self.0.len as f64).sqrt()
    }
}

/// `ta.highest` (max = true) / `ta.lowest`.
pub struct Extreme {
    w: Window,
    max: bool,
}
impl Extreme {
    pub fn new(len: usize, max: bool) -> Self {
        Self { w: Window::new(len), max }
    }
    pub fn next(&mut self, x: f64) -> f64 {
        if !self.w.push(x) {
            return NA;
        }
        let it = self.w.buf.iter().copied();
        if self.max { it.fold(f64::MIN, f64::max) } else { it.fold(f64::MAX, f64::min) }
    }
}

pub struct Rsi {
    prev: f64,
    up: Ema,
    down: Ema,
}
impl Rsi {
    pub fn new(len: usize) -> Self {
        Self { prev: NA, up: Ema::rma(len), down: Ema::rma(len) }
    }
    pub fn next(&mut self, x: f64) -> f64 {
        let ch = x - self.prev;
        self.prev = x;
        let (gain, loss) = if ch.is_nan() { (NA, NA) } else { (ch.max(0.0), (-ch).max(0.0)) };
        let (u, d) = (self.up.next(gain), self.down.next(loss));
        if u.is_nan() || d.is_nan() {
            NA
        } else if d == 0.0 {
            100.0
        } else if u == 0.0 {
            0.0
        } else {
            100.0 - 100.0 / (1.0 + u / d)
        }
    }
}

/// True range. `handle_na`: on the first bar use high - low instead of na (what `ta.atr` does).
pub struct Tr {
    prev_close: f64,
}
impl Tr {
    pub fn new() -> Self {
        Self { prev_close: NA }
    }
    pub fn next(&mut self, h: f64, l: f64, c: f64, handle_na: bool) -> f64 {
        let pc = std::mem::replace(&mut self.prev_close, c);
        if pc.is_nan() {
            return if handle_na { h - l } else { NA };
        }
        (h - l).max((h - pc).abs()).max((l - pc).abs())
    }
}

pub struct Atr {
    tr: Tr,
    rma: Ema,
}
impl Atr {
    pub fn new(len: usize) -> Self {
        Self { tr: Tr::new(), rma: Ema::rma(len) }
    }
    pub fn next(&mut self, h: f64, l: f64, c: f64) -> f64 {
        let tr = self.tr.next(h, l, c, true);
        self.rma.next(tr)
    }
}

pub struct Macd {
    fast: Ema,
    slow: Ema,
    signal: Ema,
}
impl Macd {
    pub fn new(fast: usize, slow: usize, signal: usize) -> Self {
        Self { fast: Ema::new(fast), slow: Ema::new(slow), signal: Ema::new(signal) }
    }
    /// (macd, signal, histogram)
    pub fn next(&mut self, x: f64) -> (f64, f64, f64) {
        let m = self.fast.next(x) - self.slow.next(x);
        let s = self.signal.next(m);
        (m, s, m - s)
    }
}

/// `ta.crossover` / `ta.crossunder` on the current and previous bar.
pub struct Cross {
    pa: f64,
    pb: f64,
}
impl Cross {
    pub fn new() -> Self {
        Self { pa: NA, pb: NA }
    }
    /// (crossed over, crossed under)
    pub fn next(&mut self, a: f64, b: f64) -> (bool, bool) {
        let r = (a > b && self.pa <= self.pb, a < b && self.pa >= self.pb);
        (self.pa, self.pb) = (a, b);
        r
    }
}

/// `ta.change(x, len)` = x - x[len].
pub struct Change {
    buf: VecDeque<f64>,
    len: usize,
}
impl Change {
    pub fn new(len: usize) -> Self {
        Self { buf: VecDeque::new(), len }
    }
    pub fn next(&mut self, x: f64) -> f64 {
        self.buf.push_back(x);
        if self.buf.len() > self.len + 1 {
            self.buf.pop_front();
        }
        if self.buf.len() == self.len + 1 { x - self.buf[0] } else { NA }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sma_ema_rma_seed_and_values() {
        let xs = [1.0, 2.0, 3.0, 4.0, 5.0];
        let mut s = Sma::new(3);
        let out: Vec<f64> = xs.iter().map(|&x| s.next(x)).collect();
        assert!(out[1].is_nan() && out[2] == 2.0 && out[4] == 4.0);
        let mut e = Ema::new(3); // alpha 0.5, seeded with sma(1,2,3)=2
        let out: Vec<f64> = xs.iter().map(|&x| e.next(x)).collect();
        assert!(out[1].is_nan() && out[2] == 2.0 && out[3] == 3.0 && out[4] == 4.0);
        // na inputs are skipped while seeding
        let mut e = Ema::new(2);
        let out: Vec<f64> = [NA, 1.0, 3.0].iter().map(|&x| e.next(x)).collect();
        assert!(out[0].is_nan() && out[2] == 2.0);
    }

    #[test]
    fn rsi_extremes_and_stdev() {
        let mut r = Rsi::new(2);
        let out: Vec<f64> = [1.0, 2.0, 3.0, 4.0].iter().map(|&x| r.next(x)).collect();
        assert!(out[1].is_nan() && out[2] == 100.0 && out[3] == 100.0);
        let mut sd = Stdev::new(2);
        sd.next(1.0);
        assert_eq!(sd.next(3.0), 1.0);
        let mut c = Cross::new();
        assert_eq!(c.next(1.0, 2.0), (false, false)); // no previous bar
        assert_eq!(c.next(3.0, 2.0), (true, false));
        assert_eq!(c.next(1.0, 2.0), (false, true));
    }
}
