//! Pine Script (v5/v6, plus v4 names) interpreter. Runs bar by bar in lockstep with the engine,
//! so `strategy.position_size` & co. are live, like TradingView.
//! - statements: declarations, `var`, `:=`/`+=`, tuples, if/else, switch, for/for-in/while with
//!   break/continue, `if`/`switch` expressions, user functions (tuple returns, defaults)
//! - every ta.* call site keeps its own state, separately per user-function call site
//! - request.security (same or higher timeframe) with TradingView's historical semantics
//! - strategy() settings, strategy.entry/order/exit/close/cancel incl. limit/stop, partial exits
//! - arrays, line/label/box drawings, plot colors, plotshape/plotchar, logs
//! ponytail: runtime values are numbers (arrays/drawings are numeric handles; strings are
//! compile-time constants or rendered on the spot for labels, logs and order ids). No matrices,
//! maps, UDTs, methods declarations, libraries, or lower-timeframe requests.
mod builtins;
mod parse;
#[cfg(test)]
mod tests;

use crate::engine::{Bar, Ctx, Order, QtyType, Settings, Strategy};
use crate::ta::*;
use builtins::{BoxObj, LabelObj, LineObj, Store, TableObj};
pub use builtins::{css, Drawings};
pub use parse::{Chart, InputDef};
use parse::{b2f, Expr, Func, Parser, Security, Slot, Src, Stmt};
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::rc::Rc;

const NA: f64 = f64::NAN;
/// Iterations one loop may run on one bar (TradingView also aborts runaway loops).
const MAX_LOOP: usize = 100_000;
const MAX_LOGS: usize = 5_000;
const MAX_MARKERS: usize = 20_000;

// ---------- strategy() declaration ----------

/// Backtest settings the script declares in strategy(...), like TradingView's Properties defaults.
#[derive(Debug)]
pub struct Decl {
    pub overlay: bool,
    process_on_close: Option<bool>,
    initial_capital: Option<f64>,
    commission_pct: Option<f64>,
    slippage: Option<f64>,
    qty: Option<(QtyType, f64)>,
    pyramiding: Option<usize>,
    max_lines: usize,
    max_labels: usize,
    max_boxes: usize,
}

fn declaration(stmts: &[Stmt], warnings: &mut Vec<String>) -> Decl {
    let mut d = Decl {
        overlay: false,
        process_on_close: None,
        initial_capital: None,
        commission_pct: None,
        slippage: None,
        qty: None,
        pyramiding: None,
        max_lines: 50,
        max_labels: 50,
        max_boxes: 50,
    };
    for st in stmts {
        let Stmt::Expr(Expr::Call(n, args, _)) = st else { continue };
        if n != "strategy" && n != "indicator" {
            continue;
        }
        let (mut comm_type, mut comm, mut qty_type, mut qty) = (0.0, None, None, None);
        for a in args {
            let (Some(name), Some(v)) = (a.name.as_deref(), parse::literal(&a.e)) else { continue };
            match name {
                "overlay" => d.overlay = v != 0.0,
                "process_orders_on_close" => d.process_on_close = Some(v != 0.0),
                "initial_capital" => d.initial_capital = Some(v),
                "slippage" => d.slippage = Some(v),
                "commission_type" => comm_type = v,
                "commission_value" => comm = Some(v),
                "default_qty_type" => qty_type = Some(v),
                "default_qty_value" => qty = Some(v),
                "pyramiding" => d.pyramiding = Some(v.max(1.0) as usize),
                "max_lines_count" => d.max_lines = v as usize,
                "max_labels_count" => d.max_labels = v as usize,
                "max_boxes_count" => d.max_boxes = v as usize,
                "calc_on_every_tick" | "calc_on_order_fills" if v != 0.0 => {
                    warnings.push(format!("{name} is not supported: the script runs once per bar close"))
                }
                _ => {}
            }
        }
        match (comm, comm_type) {
            (Some(v), t) if t == 0.0 => d.commission_pct = Some(v),
            (Some(_), _) => warnings.push("only commission_type = strategy.commission.percent is supported; using the panel's commission".into()),
            _ => {}
        }
        if qty_type.is_some() || qty.is_some() {
            let t = match qty_type.unwrap_or(0.0) as i64 {
                1 => QtyType::Cash,
                2 => QtyType::PercentOfEquity,
                _ => QtyType::Fixed,
            };
            d.qty = Some((t, qty.unwrap_or(1.0)));
        }
    }
    d
}

// ---------- runtime types ----------

enum Ta {
    Sma(Sma),
    Ema(Ema),
    Wma(Wma),
    Stdev(Stdev),
    Rsi(Rsi),
    Ext(Extreme),
    Atr(Atr),
    Tr(Tr),
    Cross(Cross),
    Change(Change),
    Macd(Macd),
    Bb(Sma, Stdev),
    Fix(f64),
}

pub struct Plot {
    pub title: String,
    pub values: Vec<f64>,
    /// per-bar colors (empty = default color; NaN = hidden; infinity = default)
    pub colors: Vec<f64>,
    /// plot.style_* index (2, 3 = histogram/columns)
    pub style: i32,
    pub width: f64,
}

#[derive(Serialize)]
pub struct Log {
    pub time: i64,
    pub level: &'static str,
    pub msg: String,
}

/// plotshape/plotchar marker.
#[derive(Serialize)]
pub struct Marker {
    pub time: i64,
    pub position: &'static str,
    pub shape: &'static str,
    pub color: Option<String>,
    pub text: String,
    pub price: Option<f64>,
}

enum Flow {
    Next,
    Break,
    Continue,
}

pub struct Pine {
    stmts: Vec<Stmt>,
    funcs: Vec<Func>,
    is_var: Vec<bool>,
    globals: Vec<Vec<f64>>,
    /// function locals, per call-site frame
    locals: HashMap<(u64, usize), Vec<f64>>,
    inited: HashSet<(u64, usize)>,
    hist: HashMap<(u64, usize), Vec<f64>>,
    ta: HashMap<(u64, usize), Ta>,
    str_consts: HashMap<usize, String>,
    /// string arguments of user-function parameters: (frame, local slot) -> value
    str_locals: HashMap<(u64, usize), String>,
    /// 0 at top level; a hash of the call-site chain inside user functions and request.security
    frame: u64,
    /// chart bar index while evaluating a request.security expression (globals are read there)
    sec_i: Option<usize>,
    /// exchange timezone, default for time functions
    chart_tz: Option<String>,
    securities: Vec<(String, String)>,
    sec_data: HashMap<(String, String), Rc<Vec<Bar>>>,
    sec_values: HashMap<(u64, usize), Vec<Vec<f64>>>,
    arrays: Vec<Vec<f64>>,
    array_of: HashMap<(u64, usize), usize>,
    lines: Store<LineObj>,
    labels: Store<LabelObj>,
    boxes: Store<BoxObj>,
    tables: Store<TableObj>,
    plot_of: HashMap<usize, usize>,
    /// input call node id -> value replacing its default
    overrides: HashMap<usize, f64>,
    pub inputs: Vec<InputDef>,
    pub plots: Vec<Plot>,
    pub markers: Vec<Marker>,
    pub decl: Decl,
    pub warnings: Vec<String>,
    pub logs: VecDeque<Log>,
}

struct Env<'a> {
    bars: &'a [Bar],
    i: usize,
    ctx: &'a Ctx<'a>,
    orders: &'a mut Vec<Order>,
    funcs: &'a [Func],
}

fn truthy(v: f64) -> bool {
    v != 0.0 && !v.is_nan()
}
fn arith(op: &str, x: f64, y: f64) -> f64 {
    let r = match op {
        "+" => x + y,
        "-" => x - y,
        "*" => x * y,
        "/" => x / y,
        _ => x % y,
    };
    if r.is_finite() { r } else { NA } // Pine: division by zero -> na
}
fn src(bars: &[Bar], i: usize, s: Src) -> f64 {
    let b = &bars[i];
    match s {
        Src::Open => b.open,
        Src::High => b.high,
        Src::Low => b.low,
        Src::Close => b.close,
        Src::Volume => b.volume,
        Src::Hl2 => (b.high + b.low) / 2.0,
        Src::Hlc3 => (b.high + b.low + b.close) / 3.0,
        Src::Ohlc4 => (b.open + b.high + b.low + b.close) / 4.0,
        Src::Time => b.utc() as f64 * 1000.0, // Pine time: UTC milliseconds
        Src::BarIndex => i as f64,
    }
}
fn length(name: &str, v: f64) -> Result<usize, String> {
    if v >= 1.0 && v.fract() == 0.0 { Ok(v as usize) } else { Err(format!("{name}: length must be a positive integer, got {v}")) }
}
fn mix(frame: u64, id: usize) -> u64 {
    frame.wrapping_mul(0x100_0000_01b3).wrapping_add(id as u64 + 1)
}

impl Pine {
    /// Replaces input defaults (by input id) for this run.
    pub fn set_inputs(&mut self, values: &HashMap<usize, f64>) {
        self.overrides = values.iter().filter(|(k, _)| self.inputs.iter().any(|d| d.id == **k)).map(|(k, v)| (*k, *v)).collect();
    }

    pub fn compile(src: &str, chart: Chart) -> Result<Self, String> {
        Self::compile_with(src, chart, &HashMap::new())
    }

    /// Compiles with inputs (by id) replacing their defaults.
    pub fn compile_with(src: &str, chart: Chart, inputs: &HashMap<usize, f64>) -> Result<Self, String> {
        let chart_tz = chart.tz.clone();
        let mut p = Parser::new(src, chart)?;
        p.overrides = inputs.clone();
        let stmts = p.block(0)?;
        let mut warnings = p.warnings;
        let decl = declaration(&stmts, &mut warnings);
        let n = p.is_var.len();
        let mut pine = Pine {
            stmts,
            funcs: p.defs,
            is_var: p.is_var,
            globals: vec![vec![]; n],
            locals: HashMap::new(),
            inited: HashSet::new(),
            hist: HashMap::new(),
            ta: HashMap::new(),
            str_consts: p.str_consts,
            str_locals: HashMap::new(),
            frame: 0,
            sec_i: None,
            chart_tz,
            securities: p.securities,
            overrides: HashMap::new(),
            inputs: p.inputs,
            sec_data: HashMap::new(),
            sec_values: HashMap::new(),
            arrays: vec![],
            array_of: HashMap::new(),
            lines: Store::new(),
            labels: Store::new(),
            boxes: Store::new(),
            tables: Store::new(),
            plot_of: HashMap::new(),
            plots: vec![],
            markers: vec![],
            decl,
            warnings,
            logs: VecDeque::new(),
        };
        pine.set_inputs(inputs);
        Ok(pine)
    }

    /// (symbol, timeframe) data the script's request.security calls still need.
    pub fn needs(&self) -> Vec<(String, String)> {
        self.securities.iter().filter(|k| !self.sec_data.contains_key(*k)).cloned().collect()
    }
    pub fn provide(&mut self, symbol: String, tf: String, bars: Vec<Bar>) {
        self.sec_data.insert((symbol, tf), Rc::new(bars));
    }

    /// Apply the script's strategy() settings over the panel's, like TradingView's Properties defaults.
    /// Returns a note describing what was taken from the script.
    pub fn apply_decl(&self, s: &mut Settings) -> Option<String> {
        let d = &self.decl;
        let mut used = vec![];
        if let Some(v) = d.initial_capital {
            s.initial_capital = v;
            used.push(format!("initial_capital = {v}"));
        }
        if let Some((t, v)) = d.qty {
            (s.qty_type, s.qty) = (t, v);
            used.push(format!("default qty = {v} ({})", match t {
                QtyType::Fixed => "units",
                QtyType::Cash => "cash",
                QtyType::PercentOfEquity => "% of equity",
            }));
        }
        if let Some(v) = d.commission_pct {
            s.commission_pct = v;
            used.push(format!("commission = {v}%"));
        }
        if let Some(v) = d.slippage {
            s.slippage_ticks = v;
            used.push(format!("slippage = {v} ticks"));
        }
        if let Some(v) = d.process_on_close {
            s.process_orders_on_close = v;
            used.push(format!("process_orders_on_close = {v}"));
        }
        if let Some(v) = d.pyramiding {
            s.pyramiding = v;
            used.push(format!("pyramiding = {v}"));
        }
        (!used.is_empty()).then(|| format!("Using the script's strategy() settings instead of the panel: {}.", used.join(", ")))
    }

    fn get(&self, (s, local): Slot, k: usize) -> f64 {
        if local {
            self.locals.get(&(self.frame, s)).and_then(|v| v.get(k)).copied().unwrap_or(NA)
        } else {
            self.globals[s].get(k).copied().unwrap_or(NA)
        }
    }
    fn set(&mut self, (s, local): Slot, i: usize, v: f64) {
        if local {
            let vals = self.locals.entry((self.frame, s)).or_default();
            if vals.len() <= i {
                vals.resize(i + 1, NA);
            }
            vals[i] = v;
        } else if let Some(x) = self.globals[s].get_mut(i) {
            *x = v;
        }
    }
    /// Index for reading a variable: globals are indexed by chart bar, also inside request.security.
    fn var_index(&self, (_, local): Slot, i: usize) -> usize {
        if local { i } else { self.sec_i.unwrap_or(i) }
    }

    fn exec(&mut self, stmts: &[Stmt], env: &mut Env) -> Result<Flow, String> {
        let i = env.i;
        for st in stmts {
            match st {
                Stmt::Decl(slot, e) => {
                    if self.is_var[slot.0] && !self.inited.insert((if slot.1 { self.frame } else { u64::MAX }, slot.0)) {
                        continue;
                    }
                    // string constants were resolved at compile time; strings built inside a function at run time
                    let v = if matches!(e, Expr::Str(_)) {
                        NA
                    } else if slot.1 && self.is_text(e) {
                        let t = self.text(e, env)?;
                        self.str_locals.insert((self.frame, slot.0), t);
                        NA
                    } else {
                        self.eval(e, env)?
                    };
                    self.set(*slot, i, v);
                }
                Stmt::Set(slot, op, e) => {
                    let v = self.eval(e, env)?;
                    let v = match op {
                        None => v,
                        Some(o) => arith(o, self.get(*slot, i), v),
                    };
                    self.set(*slot, i, v);
                }
                Stmt::Tuple(slots, e) => {
                    let vs = self.eval_tuple(e, env)?;
                    if vs.len() != slots.len() {
                        return Err(format!("tuple of {} values assigned to {} names", vs.len(), slots.len()));
                    }
                    for (s, v) in slots.iter().zip(vs) {
                        self.set(*s, i, v);
                    }
                }
                Stmt::If(..) | Stmt::Switch(..) => {
                    if let Some(body) = self.branch(st, env)? {
                        match self.exec(body, env)? {
                            Flow::Next => {}
                            f => return Ok(f),
                        }
                    }
                }
                Stmt::For { var, from, to, step, body } => {
                    let (from, to) = (self.eval(from, env)?, self.eval(to, env)?);
                    let step = match step {
                        Some(e) => self.eval(e, env)?.abs(),
                        None => 1.0,
                    };
                    if !(step > 0.0) {
                        return Err(format!("for loop step must be > 0, got {step}"));
                    }
                    let dir = if from <= to { 1.0 } else { -1.0 };
                    let (mut x, mut n) = (from, 0);
                    while (dir > 0.0 && x <= to) || (dir < 0.0 && x >= to) {
                        self.set(*var, i, x);
                        if let Flow::Break = self.exec(body, env)? {
                            break;
                        }
                        x += dir * step;
                        n += 1;
                        if n > MAX_LOOP {
                            return Err(format!("loop ran more than {MAX_LOOP} iterations"));
                        }
                    }
                }
                Stmt::ForIn { index, var, array, body } => {
                    let h = self.eval(array, env)?;
                    let mut k = 0;
                    while let Some(v) = self.array_item(h, k)? {
                        if let Some(ix) = index {
                            self.set(*ix, i, k as f64);
                        }
                        self.set(*var, i, v);
                        if let Flow::Break = self.exec(body, env)? {
                            break;
                        }
                        k += 1;
                        if k > MAX_LOOP {
                            return Err(format!("loop ran more than {MAX_LOOP} iterations"));
                        }
                    }
                }
                Stmt::While(c, body) => {
                    let mut n = 0;
                    while truthy(self.eval(c, env)?) {
                        if let Flow::Break = self.exec(body, env)? {
                            break;
                        }
                        n += 1;
                        if n > MAX_LOOP {
                            return Err(format!("loop ran more than {MAX_LOOP} iterations"));
                        }
                    }
                }
                Stmt::Break => return Ok(Flow::Break),
                Stmt::Continue => return Ok(Flow::Continue),
                Stmt::Expr(e @ (Expr::Tuple(_) | Expr::UCall(..))) => {
                    self.eval_tuple(e, env)?;
                }
                Stmt::Expr(e) => {
                    self.eval(e, env)?;
                }
            }
        }
        Ok(Flow::Next)
    }

    /// The body an if/switch statement selects on this bar (None if no branch applies).
    fn branch<'s>(&mut self, st: &'s Stmt, env: &mut Env) -> Result<Option<&'s [Stmt]>, String> {
        Ok(match st {
            Stmt::If(c, a, b) => Some(if truthy(self.eval(c, env)?) { a } else { b }),
            Stmt::Switch(subject, arms) => {
                let s = match subject {
                    Some(e) => Some(self.eval(e, env)?),
                    None => None,
                };
                let mut chosen = None;
                for (pat, body) in arms {
                    let hit = match (pat, s) {
                        (None, _) => true,
                        (Some(p), Some(sv)) => self.eval(p, env)? == sv,
                        (Some(p), None) => truthy(self.eval(p, env)?),
                    };
                    if hit {
                        chosen = Some(body.as_slice());
                        break;
                    }
                }
                chosen
            }
            _ => None,
        })
    }

    fn eval(&mut self, e: &Expr, env: &mut Env) -> Result<f64, String> {
        let i = env.i;
        Ok(match e {
            Expr::Num(n) => *n,
            Expr::Na => NA,
            Expr::Str(s) => return Err(format!("string \"{s}\" used as a number; strings are only supported as constants, titles, labels, logs and order ids")),
            Expr::Src(s) => src(env.bars, i, *s),
            Expr::Var(s) => self.get(*s, self.var_index(*s, i)),
            Expr::Ctx(k) => {
                let c = env.ctx;
                match *k {
                    "position_size" => c.position_size,
                    "avg_price" => c.avg_price,
                    "mintick" => c.mintick,
                    "pointvalue" => c.pointvalue,
                    "initial_capital" => c.initial_capital,
                    "open_trades" => c.open_trades as f64,
                    "closed_trades" => c.closed_trades as f64,
                    "net_profit" => c.net_profit,
                    "open_profit" => c.open_profit,
                    "gross_profit" => c.gross_profit,
                    "gross_loss" => c.gross_loss,
                    "win_trades" => c.win_trades as f64,
                    "loss_trades" => c.loss_trades as f64,
                    _ => c.equity,
                }
            }
            Expr::Un(op, a) => {
                let v = self.eval(a, env)?;
                if *op == "-" { -v } else { b2f(!truthy(v)) }
            }
            Expr::Bin(op @ ("==" | "!="), a, b) if self.is_text(a) || self.is_text(b) => {
                let (x, y) = (self.text(a, env)?, self.text(b, env)?);
                b2f((x == y) == (*op == "=="))
            }
            Expr::Bin(op, a, b) => {
                let (x, y) = (self.eval(a, env)?, self.eval(b, env)?);
                match *op {
                    "and" => b2f(truthy(x) && truthy(y)),
                    "or" => b2f(truthy(x) || truthy(y)),
                    "==" => b2f(x == y),
                    "!=" => b2f(!x.is_nan() && !y.is_nan() && x != y),
                    "<" => b2f(x < y),
                    ">" => b2f(x > y),
                    "<=" => b2f(x <= y),
                    ">=" => b2f(x >= y),
                    o => arith(o, x, y),
                }
            }
            Expr::Tern(c, a, b) => {
                if truthy(self.eval(c, env)?) { self.eval(a, env)? } else { self.eval(b, env)? }
            }
            Expr::Hist(x, n, id) => {
                let n = self.eval(n, env)?;
                if !(n >= 0.0) {
                    return Err(format!("history offset must be >= 0, got {n}"));
                }
                match **x {
                    Expr::Var(s) => self.var_index(s, i).checked_sub(n as usize).map_or(NA, |k| self.get(s, k)),
                    Expr::Src(s) => i.checked_sub(n as usize).map_or(NA, |k| src(env.bars, k, s)),
                    _ => {
                        let v = self.eval(x, env)?;
                        let h = self.hist.entry((self.frame, *id)).or_insert_with(|| vec![NA; env.bars.len()]);
                        h[i] = v;
                        i.checked_sub(n as usize).map_or(NA, |k| h[k])
                    }
                }
            }
            Expr::Call(name, args, id) => self.call(name, args, *id, env)?,
            Expr::UCall(..) | Expr::Cond(_) | Expr::Security(_) => {
                let r = self.eval_tuple(e, env)?;
                if r.len() != 1 {
                    return Err(format!("this expression returns {} values; use [a, b, ...] = ...", r.len()));
                }
                r[0]
            }
            Expr::Tuple(_) => return Err("a tuple [a, b] can only be returned from a function or assigned with [x, y] = ...".into()),
        })
    }

    /// Evaluates an expression that may produce several values (tuples, functions, if/switch, security).
    fn eval_tuple(&mut self, e: &Expr, env: &mut Env) -> Result<Vec<f64>, String> {
        match e {
            Expr::Tuple(es) => es.iter().map(|x| self.eval(x, env)).collect(),
            Expr::UCall(f, args, id) => self.ucall(*f, args, *id, env),
            Expr::Cond(st) => match self.branch(st, env)? {
                Some(body) if !body.is_empty() => self.exec_value(body, env),
                _ => Ok(vec![NA]),
            },
            Expr::Security(s) => self.security(s, env),
            Expr::Call(name, args, id) if name == "ta.macd" || name == "ta.bb" => self.tuple_call(name, args, *id, env),
            e => Ok(vec![self.eval(e, env)?]),
        }
    }

    /// Calls a user function. Its locals and ta.* state live in a frame keyed by this call site.
    fn ucall(&mut self, f: usize, args: &[parse::Arg], id: usize, env: &mut Env) -> Result<Vec<f64>, String> {
        let funcs = env.funcs;
        let func = &funcs[f];
        let positional: Vec<&Expr> = args.iter().filter(|a| a.name.is_none()).map(|a| &a.e).collect();
        if positional.len() > func.params.len() {
            return Err(format!("{} takes {} arguments, got {}", func.name, func.params.len(), positional.len()));
        }
        let mut vals = Vec::with_capacity(func.params.len());
        let mut texts = vec![];
        for (k, (name, slot, default)) in func.params.iter().enumerate() {
            let e = args
                .iter()
                .find(|a| a.name.as_deref() == Some(name))
                .map(|a| &a.e)
                .or_else(|| positional.get(k).copied())
                .or(default.as_ref())
                .ok_or_else(|| format!("{}: missing argument '{name}'", func.name))?;
            // a string argument (label text, log message, order id...) travels as text
            if self.is_text(e) {
                texts.push((*slot, self.text(e, env)?));
                vals.push(NA);
            } else {
                vals.push(self.eval(e, env)?);
            }
        }
        let caller = self.frame;
        self.frame = mix(caller, id);
        for (slot, t) in texts {
            self.str_locals.insert((self.frame, slot), t);
        }
        for ((_, slot, _), v) in func.params.iter().zip(vals) {
            self.set((*slot, true), env.i, v);
        }
        let r = self.exec_value(&func.body, env);
        self.frame = caller;
        r
    }

    /// Runs a body; its value is the last statement's.
    fn exec_value(&mut self, body: &[Stmt], env: &mut Env) -> Result<Vec<f64>, String> {
        let (last, init) = body.split_last().expect("non-empty body");
        self.exec(init, env)?;
        match last {
            Stmt::Expr(e) => self.eval_tuple(e, env),
            Stmt::Decl(slot, _) | Stmt::Set(slot, ..) => {
                self.exec(std::slice::from_ref(last), env)?;
                Ok(vec![self.get(*slot, env.i)])
            }
            Stmt::If(..) | Stmt::Switch(..) => match self.branch(last, env)? {
                Some(b) if !b.is_empty() => self.exec_value(b, env),
                _ => Ok(vec![NA]),
            },
            _ => {
                self.exec(std::slice::from_ref(last), env)?;
                Ok(vec![NA])
            }
        }
    }

    /// request.security on historical bars, as TradingView computes it:
    /// lookahead_off -> the higher-timeframe value appears on the chart bar that completes that
    /// HTF bar (earlier chart bars see the previous HTF bar); lookahead_on -> every chart bar of the
    /// period sees its final value. The expression runs on the HTF bars with its own ta.* state.
    fn security(&mut self, s: &Security, env: &mut Env) -> Result<Vec<f64>, String> {
        let data = self.sec_data.get(&(s.sym.clone(), s.tf.to_string())).cloned().ok_or_else(|| format!("no data for {} {}", s.sym, s.tf))?;
        let width = if let Expr::Tuple(es) = &s.expr { es.len() } else { 1 };
        let i = env.i;
        let period = |t: i64| data.partition_point(|b| b.time <= t).checked_sub(1);
        let Some(p) = period(env.bars[i].time) else { return Ok(vec![NA; width]) };
        let confirmed = env.bars.get(i + 1).is_none_or(|nb| period(nb.time).is_some_and(|q| q > p));
        if s.gaps {
            let fresh = if s.lookahead { i == 0 || period(env.bars[i - 1].time) != Some(p) } else { confirmed };
            if !fresh {
                return Ok(vec![NA; width]);
            }
        }
        let Some(k) = (if s.lookahead || confirmed { Some(p) } else { p.checked_sub(1) }) else { return Ok(vec![NA; width]) };
        let key = (self.frame, s.id);
        let done = self.sec_values.get(&key).map_or(0, Vec::len);
        for j in done..=k {
            let (frame, sec_i) = (self.frame, self.sec_i);
            (self.frame, self.sec_i) = (mix(frame, s.id), Some(sec_i.unwrap_or(i)));
            let mut orders = vec![];
            let mut sub = Env { bars: &data, i: j, ctx: env.ctx, orders: &mut orders, funcs: env.funcs };
            let r = self.eval_tuple(&s.expr, &mut sub);
            (self.frame, self.sec_i) = (frame, sec_i);
            self.sec_values.entry(key).or_default().push(r?);
        }
        Ok(self.sec_values[&key][k].clone())
    }
}

impl Strategy for Pine {
    fn on_bar(&mut self, i: usize, bars: &[Bar], ctx: &Ctx, orders: &mut Vec<Order>) -> Result<(), String> {
        let is_var = &self.is_var;
        let carry = |v: &mut Vec<f64>, s: usize| {
            let c = if is_var[s] { v.last().copied().unwrap_or(NA) } else { NA };
            v.push(c);
        };
        for (s, v) in self.globals.iter_mut().enumerate() {
            carry(v, s);
        }
        for ((_, s), v) in self.locals.iter_mut() {
            carry(v, *s);
        }
        for p in &mut self.plots {
            p.values.push(NA);
            if !p.colors.is_empty() {
                p.colors.push(f64::INFINITY);
            }
        }
        let stmts = std::mem::take(&mut self.stmts);
        let funcs = std::mem::take(&mut self.funcs);
        let r = self.exec(&stmts, &mut Env { bars, i, ctx, orders, funcs: &funcs });
        (self.stmts, self.funcs) = (stmts, funcs);
        r.map(|_| ()).map_err(|e| format!("Pine runtime error on bar {i}: {e}"))
    }
}
