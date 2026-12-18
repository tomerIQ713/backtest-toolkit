//! Pine Script lexer and parser -> AST.
use super::builtins::{constant, is_builtin, method_namespaces, rgba};
use std::collections::HashMap;

// ---------- lexer ----------

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Tok {
    Num(f64),
    Str(String),
    Id(String),
    Op(&'static str),
}

const OPS: &[&str] = &[
    ":=", "+=", "-=", "*=", "/=", "==", "!=", "<=", ">=", "=>", "(", ")", "[", "]", ",", "?", ":", "=", "<", ">", "+", "-", "*", "/", "%",
];

fn lex(line: &str, no: usize) -> Result<Vec<Tok>, String> {
    let s: Vec<char> = line.chars().collect();
    let (mut i, mut out) = (0, vec![]);
    while i < s.len() {
        let c = s[i];
        if c.is_whitespace() {
            i += 1;
        } else if c == '/' && s.get(i + 1) == Some(&'/') {
            break;
        } else if c.is_ascii_digit() || (c == '.' && s.get(i + 1).is_some_and(char::is_ascii_digit)) {
            let st = i;
            while i < s.len()
                && (s[i].is_ascii_digit() || s[i] == '.' || matches!(s[i], 'e' | 'E') || (matches!(s[i], '+' | '-') && matches!(s[i - 1], 'e' | 'E')))
            {
                i += 1;
            }
            let t: String = s[st..i].iter().collect();
            out.push(Tok::Num(t.parse().map_err(|_| format!("line {no}: bad number '{t}'"))?));
        } else if c.is_alphabetic() || c == '_' {
            let st = i;
            while i < s.len() && (s[i].is_alphanumeric() || s[i] == '_' || s[i] == '.') {
                i += 1;
            }
            out.push(Tok::Id(s[st..i].iter().collect()));
        } else if c == '#' {
            // color literal #RRGGBB or #RRGGBBAA
            let st = i + 1;
            i += 1;
            while i < s.len() && s[i].is_ascii_hexdigit() {
                i += 1;
            }
            let hex: String = s[st..i].iter().collect();
            let v = u32::from_str_radix(&hex, 16).map_err(|_| format!("line {no}: bad color #{hex}"))?;
            out.push(Tok::Num(match hex.len() {
                6 => rgba(v >> 16, (v >> 8) & 255, v & 255, 255),
                8 => rgba(v >> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255),
                _ => return Err(format!("line {no}: bad color #{hex}")),
            }));
        } else if c == '"' || c == '\'' {
            let mut text = String::new();
            i += 1;
            while i < s.len() && s[i] != c {
                if s[i] == '\\' && i + 1 < s.len() {
                    i += 1;
                    text.push(match s[i] {
                        'n' => '\n',
                        't' => '\t',
                        x => x,
                    });
                } else {
                    text.push(s[i]);
                }
                i += 1;
            }
            if i >= s.len() {
                return Err(format!("line {no}: unterminated string"));
            }
            out.push(Tok::Str(text));
            i += 1;
        } else {
            let rest: String = s[i..(i + 2).min(s.len())].iter().collect();
            let op = OPS.iter().find(|op| rest.starts_with(**op)).ok_or(format!("line {no}: unexpected character '{c}'"))?;
            out.push(Tok::Op(op));
            i += op.len();
        }
    }
    Ok(out)
}

pub(super) struct Line {
    indent: usize,
    toks: Vec<Tok>,
    no: usize,
}

/// Physical lines -> logical lines. A line continues the previous one while brackets are open
/// or when it is indented by a non-multiple of 4 spaces (Pine's wrapping rule).
fn logical_lines(src: &str) -> Result<Vec<Line>, String> {
    let (mut out, mut depth): (Vec<Line>, i32) = (vec![], 0);
    for (k, raw) in src.lines().enumerate() {
        let toks = lex(raw, k + 1)?;
        if toks.is_empty() {
            continue;
        }
        let spaces: usize = raw.chars().take_while(|c| c.is_whitespace()).map(|c| if c == '\t' { 4 } else { 1 }).sum();
        let continues = depth > 0 || spaces % 4 != 0;
        depth += toks.iter().map(|t| match t {
            Tok::Op("(" | "[") => 1,
            Tok::Op(")" | "]") => -1,
            _ => 0,
        }).sum::<i32>();
        match out.last_mut() {
            Some(prev) if continues => prev.toks.extend(toks),
            _ => out.push(Line { indent: spaces / 4, toks, no: k + 1 }),
        }
    }
    Ok(out)
}

// ---------- AST ----------

#[derive(Clone, Copy, Debug)]
pub(super) enum Src {
    Open,
    High,
    Low,
    Close,
    Volume,
    Hl2,
    Hlc3,
    Ohlc4,
    Time,
    BarIndex,
}

/// Variable slot: (index, is function-local).
pub(super) type Slot = (usize, bool);

#[derive(Debug)]
pub(super) enum Expr {
    Num(f64),
    Str(String),
    Na,
    Src(Src),
    Var(Slot),
    /// account/symbol state: strategy.*, syminfo.mintick
    Ctx(&'static str),
    Un(&'static str, Box<Expr>),
    Bin(&'static str, Box<Expr>, Box<Expr>),
    Tern(Box<Expr>, Box<Expr>, Box<Expr>),
    /// expr[offset], node id
    Hist(Box<Expr>, Box<Expr>, usize),
    /// builtin: name, args, node id
    Call(String, Vec<Arg>, usize),
    /// user function: index, args, node id
    UCall(usize, Vec<Arg>, usize),
    Tuple(Vec<Expr>),
    /// `if` / `switch` used as an expression: the chosen branch's last value
    Cond(Box<Stmt>),
    Security(Box<Security>),
}

#[derive(Debug)]
pub(super) struct Arg {
    pub name: Option<String>,
    pub e: Expr,
}

#[derive(Debug)]
pub(super) struct Security {
    pub sym: String,
    pub tf: &'static str,
    pub expr: Expr,
    pub lookahead: bool,
    pub gaps: bool,
    pub id: usize,
}

#[derive(Debug)]
pub(super) enum Stmt {
    Decl(Slot, Expr),
    Set(Slot, Option<&'static str>, Expr),
    Tuple(Vec<Slot>, Expr),
    If(Expr, Vec<Stmt>, Vec<Stmt>),
    /// subject (None = boolean arms); arms: (pattern, None = default)
    Switch(Option<Expr>, Vec<(Option<Expr>, Vec<Stmt>)>),
    For { var: Slot, from: Expr, to: Expr, step: Option<Expr>, body: Vec<Stmt> },
    ForIn { index: Option<Slot>, var: Slot, array: Expr, body: Vec<Stmt> },
    While(Expr, Vec<Stmt>),
    Break,
    Continue,
    Expr(Expr),
}

#[derive(Debug)]
pub(super) struct Func {
    pub name: String,
    /// (name, local slot, default)
    pub params: Vec<(String, usize, Option<Expr>)>,
    pub body: Vec<Stmt>,
}

/// Symbol and timeframe of the chart the script runs on.
#[derive(Clone, Debug)]
pub struct Chart {
    pub symbol: String,
    /// "1m" | "5m" | "15m" | "1h" | "1D"
    pub tf: String,
    /// exchange timezone (IANA), for time functions without an explicit timezone
    pub tz: Option<String>,
}

/// TradingView or internal timeframe string -> internal id.
pub(super) fn norm_tf(s: &str) -> Option<&'static str> {
    Some(match s.trim() {
        "1" | "1m" => "1m",
        "5" | "5m" => "5m",
        "15" | "15m" => "15m",
        "30" | "30m" => "30m",
        "60" | "60m" | "1h" | "1H" => "1h",
        "240" | "4h" | "4H" => "4h",
        "D" | "1D" | "1d" => "1D",
        "W" | "1W" | "1w" => "1W",
        "M" | "1M" => "1M",
        _ => return None,
    })
}
pub(super) fn tf_seconds(tf: &str) -> i64 {
    // "3m", "4h", "1D", "1W", "1M"; a bare number is minutes like TradingView's "60"
    let split = tf.find(|c: char| !c.is_ascii_digit()).unwrap_or(tf.len());
    let n: i64 = tf[..split].parse().unwrap_or(1);
    n * match &tf[split..] {
        "" | "m" => 60,
        "h" => 3600,
        "D" => 86_400,
        "W" => 604_800,
        _ => 2_592_000,
    }
}

/// Pine v4 names -> v5.
fn normalize(name: &str) -> String {
    match name {
        "sma" | "ema" | "rma" | "wma" | "rsi" | "atr" | "stdev" | "highest" | "lowest" | "crossover" | "crossunder" | "cross"
        | "change" | "tr" | "macd" | "bb" => format!("ta.{name}"),
        "abs" | "max" | "min" | "round" | "sqrt" | "log" | "exp" | "pow" | "floor" | "ceil" | "sign" => format!("math.{name}"),
        "study" => "indicator".into(),
        "tostring" => "str.tostring".into(),
        "security" => "request.security".into(),
        _ => name.into(),
    }
}

const LEVELS: &[&[&str]] = &[&["or"], &["and"], &["==", "!="], &["<", ">", "<=", ">="], &["+", "-"], &["*", "/", "%"]];
const TYPE_WORDS: &[&str] = &["int", "float", "bool", "string", "color", "line", "label", "box", "table", "array", "series", "simple", "const", "input"];

pub(super) fn b2f(b: bool) -> f64 {
    b as u8 as f64
}

/// Named arg, else the `pos`-th positional one.
pub(super) fn arg<'a>(args: &'a [Arg], pos: usize, name: &str) -> Option<&'a Expr> {
    args.iter()
        .find(|a| a.name.as_deref() == Some(name))
        .or_else(|| args.iter().filter(|a| a.name.is_none()).nth(pos))
        .map(|a| &a.e)
}

/// An `input.*` with a literal default: a tunable parameter for optimization. Numbers and bools
/// are replaced at run time; a string input with `options` is a choice, its value the option index,
/// replaced at compile time (strings are compile-time constants here).
#[derive(serde::Serialize, Clone, Debug)]
pub struct InputDef {
    pub id: usize,
    pub title: String,
    pub kind: &'static str,
    pub defval: f64,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub step: Option<f64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<String>,
}

pub(super) fn literal(e: &Expr) -> Option<f64> {
    match e {
        Expr::Num(n) => Some(*n),
        Expr::Un("-", x) => literal(x).map(|v| -v),
        _ => None,
    }
}

pub(super) struct Parser {
    lines: Vec<Line>,
    li: usize,
    toks: Vec<Tok>,
    ti: usize,
    no: usize,
    chart: Chart,
    globals: HashMap<String, usize>,
    /// Some while parsing a function body
    locals: Option<HashMap<String, usize>>,
    pub is_var: Vec<bool>,
    pub nodes: usize,
    /// > 0 inside if/loop/switch bodies and ternary branches, where ta.* calls don't run exactly once per bar
    cond: usize,
    loops: usize,
    funcs: HashMap<String, usize>,
    pub defs: Vec<Func>,
    /// global slots holding a constant string (`grp = "Sizing"`, input.string defaults)
    pub str_consts: HashMap<usize, String>,
    /// declared object type of a variable (array/line/label/box), for `x.method()` calls
    obj_types: HashMap<Slot, &'static str>,
    /// (symbol, timeframe) pairs requested via request.security
    pub securities: Vec<(String, String)>,
    pub inputs: Vec<InputDef>,
    /// input id -> value chosen for this compile (string inputs: option index)
    pub overrides: HashMap<usize, f64>,
    pub warnings: Vec<String>,
}

impl Parser {
    pub fn new(src: &str, chart: Chart) -> Result<Self, String> {
        Ok(Parser {
            lines: logical_lines(src)?,
            li: 0,
            toks: vec![],
            ti: 0,
            no: 0,
            chart,
            globals: HashMap::new(),
            locals: None,
            is_var: vec![],
            nodes: 0,
            cond: 0,
            loops: 0,
            funcs: HashMap::new(),
            defs: vec![],
            str_consts: HashMap::new(),
            obj_types: HashMap::new(),
            securities: vec![],
            inputs: vec![],
            overrides: HashMap::new(),
            warnings: vec![],
        })
    }

    fn err(&self, msg: &str) -> String {
        format!("line {}: {msg}", self.no)
    }
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.ti)
    }
    fn peek_id(&self, k: &str) -> bool {
        matches!(self.peek(), Some(Tok::Id(x)) if x == k)
    }
    fn eat(&mut self, op: &str) -> bool {
        let hit = matches!(self.peek(), Some(Tok::Op(o)) if *o == op);
        self.ti += hit as usize;
        hit
    }
    fn expect(&mut self, op: &str) -> Result<(), String> {
        if self.eat(op) { Ok(()) } else { Err(self.err(&format!("expected '{op}', found {:?}", self.peek()))) }
    }
    fn end(&self) -> Result<(), String> {
        match self.peek() {
            None => Ok(()),
            Some(t) => Err(self.err(&format!("unexpected {t:?}"))),
        }
    }
    fn node(&mut self) -> usize {
        self.nodes += 1;
        self.nodes - 1
    }
    fn load(&mut self) {
        let l = &self.lines[self.li];
        (self.toks, self.ti, self.no) = (l.toks.clone(), 0, l.no);
        self.li += 1;
    }
    fn next_is_else(&self, indent: usize) -> bool {
        self.lines.get(self.li).is_some_and(|l| l.indent == indent && matches!(l.toks.first(), Some(Tok::Id(k)) if k == "else"))
    }

    fn declare(&mut self, name: &str, is_var: bool) -> Slot {
        let idx = self.is_var.len();
        let (map, local) = match self.locals.as_mut() {
            Some(m) => (m, true),
            None => (&mut self.globals, false),
        };
        let s = *map.entry(name.to_string()).or_insert(idx);
        if s == idx {
            self.is_var.push(is_var);
        } else {
            self.is_var[s] |= is_var;
        }
        (s, local)
    }
    fn lookup(&self, name: &str) -> Option<Slot> {
        if let Some(&s) = self.locals.as_ref().and_then(|m| m.get(name)) {
            return Some((s, true));
        }
        self.globals.get(name).map(|&s| (s, false))
    }

    /// Skips type annotations (`float`, `var line`, `array<float>`, `float[]`, `series int`) before a
    /// name; returns the object type if it names one.
    fn skip_type(&mut self) -> Option<&'static str> {
        let mut obj = None;
        loop {
            let (Some(Tok::Id(w)), next) = (self.toks.get(self.ti), self.toks.get(self.ti + 1)) else { return obj };
            let Some(&word) = TYPE_WORDS.iter().find(|t| **t == w.as_str()) else { return obj };
            match next {
                Some(Tok::Op("<")) => {
                    // array<float>
                    if !matches!((self.toks.get(self.ti + 3), self.toks.get(self.ti + 4)), (Some(Tok::Op(">")), Some(Tok::Id(_)))) {
                        return obj;
                    }
                    self.ti += 4;
                    obj = Some("array");
                }
                Some(Tok::Op("[")) if matches!(self.toks.get(self.ti + 2), Some(Tok::Op("]"))) => {
                    self.ti += 3;
                    obj = Some("array");
                }
                Some(Tok::Id(_)) => {
                    self.ti += 1;
                    if matches!(word, "line" | "label" | "box" | "table") {
                        obj = Some(word);
                    }
                }
                _ => return obj,
            }
        }
    }

    pub fn block(&mut self, indent: usize) -> Result<Vec<Stmt>, String> {
        let mut out = vec![];
        while let Some(l) = self.lines.get(self.li) {
            if l.indent < indent {
                break;
            }
            if l.indent > indent {
                return Err(format!("line {}: unexpected indentation", l.no));
            }
            if self.next_is_else(indent) {
                return Err(format!("line {}: 'else' without 'if'", l.no));
            }
            self.load();
            if let Some(st) = self.stmt(indent)? {
                out.push(st);
            }
        }
        Ok(out)
    }

    /// Body of an if/loop/switch arm: one indent deeper, flagged as conditional for the ta.* warning.
    fn sub_block(&mut self, indent: usize, is_loop: bool) -> Result<Vec<Stmt>, String> {
        self.cond += 1;
        self.loops += is_loop as usize;
        let b = self.block(indent + 1);
        self.cond -= 1;
        self.loops -= is_loop as usize;
        let b = b?;
        if b.is_empty() {
            return Err(self.err("expected an indented block"));
        }
        Ok(b)
    }

    fn is_func_def(&self) -> bool {
        if !matches!((self.toks.first(), self.toks.get(1)), (Some(Tok::Id(_)), Some(Tok::Op("(")))) {
            return false;
        }
        let mut depth = 0;
        for (k, t) in self.toks.iter().enumerate().skip(1) {
            match t {
                Tok::Op("(" | "[") => depth += 1,
                Tok::Op(")" | "]") => {
                    depth -= 1;
                    if depth == 0 {
                        return matches!(self.toks.get(k + 1), Some(Tok::Op("=>")));
                    }
                }
                _ => {}
            }
        }
        false
    }

    /// Parses the statement at the current token position (the line is loaded).
    /// Returns None for function definitions (they are not statements).
    fn stmt(&mut self, indent: usize) -> Result<Option<Stmt>, String> {
        if self.ti == 0 && self.is_func_def() {
            self.func_def(indent)?;
            return Ok(None);
        }
        let st = match self.peek().cloned() {
            Some(Tok::Id(k)) if k == "if" => {
                self.ti += 1;
                return self.if_rest(indent).map(Some);
            }
            Some(Tok::Id(k)) if k == "switch" => {
                self.ti += 1;
                return self.switch_rest(indent).map(Some);
            }
            Some(Tok::Id(k)) if k == "for" => {
                self.ti += 1;
                return self.for_rest(indent).map(Some);
            }
            Some(Tok::Id(k)) if k == "while" => {
                self.ti += 1;
                let c = self.expr()?;
                self.end()?;
                return Ok(Some(Stmt::While(c, self.sub_block(indent, true)?)));
            }
            Some(Tok::Id(k)) if k == "break" || k == "continue" => {
                if self.loops == 0 {
                    return Err(self.err(&format!("'{k}' outside a loop")));
                }
                self.ti += 1;
                if k == "break" { Stmt::Break } else { Stmt::Continue }
            }
            Some(Tok::Id(k)) if matches!(k.as_str(), "import" | "export" | "type" | "method" | "enum") => {
                return Err(self.err(&format!("'{k}' is not supported yet")));
            }
            Some(Tok::Op("[")) if self.is_tuple_assign() => self.tuple()?,
            _ => self.assign_or_expr(indent)?,
        };
        self.end()?;
        Ok(Some(st))
    }

    fn if_rest(&mut self, indent: usize) -> Result<Stmt, String> {
        let cond = self.expr()?;
        self.end()?;
        let then = self.sub_block(indent, false)?;
        let mut els = vec![];
        if self.next_is_else(indent) {
            self.load();
            self.ti = 1;
            if self.peek_id("if") {
                self.ti += 1;
                els.push(self.if_rest(indent)?);
            } else {
                self.end()?;
                els = self.sub_block(indent, false)?;
            }
        }
        Ok(Stmt::If(cond, then, els))
    }

    fn switch_rest(&mut self, indent: usize) -> Result<Stmt, String> {
        let mut subject = if self.peek().is_some() { Some(self.expr()?) } else { None };
        self.end()?;
        let mut arms = vec![];
        self.cond += 1;
        let r = (|| {
            while self.lines.get(self.li).is_some_and(|l| l.indent == indent + 1) {
                self.load();
                let pat = if self.eat("=>") {
                    None
                } else {
                    let p = self.expr()?;
                    self.expect("=>")?;
                    Some(p)
                };
                let body = if self.peek().is_some() {
                    self.stmt(indent + 1)?.map(|s| vec![s]).ok_or_else(|| self.err("function definitions can't be switch arms"))?
                } else {
                    self.block(indent + 2)?
                };
                arms.push((pat, body));
            }
            Ok::<_, String>(())
        })();
        self.cond -= 1;
        r?;
        if arms.is_empty() {
            return Err(self.err("switch without arms"));
        }
        // strings don't exist at runtime: match a constant string subject now
        if let Some(s) = subject.as_ref().and_then(|e| self.string_value(e)) {
            for (p, _) in arms.iter_mut() {
                if let Some(pv) = p.as_ref().and_then(|e| self.string_value(e)) {
                    *p = Some(Expr::Num(b2f(pv == s)));
                }
            }
            subject = None;
        }
        Ok(Stmt::Switch(subject, arms))
    }

    fn for_rest(&mut self, indent: usize) -> Result<Stmt, String> {
        // for [i, x] in arr / for x in arr / for i = a to b [by s]
        let (index, name) = if self.eat("[") {
            let i = self.ident_name()?;
            self.expect(",")?;
            let x = self.ident_name()?;
            self.expect("]")?;
            (Some(i), x)
        } else {
            (None, self.ident_name()?)
        };
        if self.peek_id("in") {
            self.ti += 1;
            let array = self.expr()?;
            self.end()?;
            let index = index.map(|i| self.declare(&i, false));
            let var = self.declare(&name, false);
            let body = self.sub_block(indent, true)?;
            return Ok(Stmt::ForIn { index, var, array, body });
        }
        if index.is_some() {
            return Err(self.err("expected 'in' after 'for [i, x]'"));
        }
        self.expect("=")?;
        let from = self.expr()?;
        if !self.peek_id("to") {
            return Err(self.err("expected 'to'"));
        }
        self.ti += 1;
        let to = self.expr()?;
        let step = if self.peek_id("by") {
            self.ti += 1;
            Some(self.expr()?)
        } else {
            None
        };
        self.end()?;
        let var = self.declare(&name, false);
        let body = self.sub_block(indent, true)?;
        Ok(Stmt::For { var, from, to, step, body })
    }

    fn ident_name(&mut self) -> Result<String, String> {
        match self.peek().cloned() {
            Some(Tok::Id(n)) => {
                self.ti += 1;
                Ok(n)
            }
            t => Err(self.err(&format!("expected a name, found {t:?}"))),
        }
    }

    fn func_def(&mut self, indent: usize) -> Result<(), String> {
        if indent > 0 || self.locals.is_some() {
            return Err(self.err("functions must be declared at the top level"));
        }
        let name = self.ident_name()?;
        self.expect("(")?;
        let mut params = vec![];
        let mut types = vec![];
        if !self.eat(")") {
            loop {
                types.push(self.skip_type());
                let p = self.ident_name()?;
                let def = if self.eat("=") { Some(self.expr()?) } else { None };
                params.push((p, def));
                if !self.eat(",") {
                    self.expect(")")?;
                    break;
                }
            }
        }
        self.expect("=>")?;
        self.locals = Some(HashMap::new());
        let slots: Vec<usize> = params.iter().map(|(p, _)| self.declare(p, false).0).collect();
        for (s, t) in slots.iter().zip(types) {
            if let Some(t) = t {
                self.obj_types.insert((*s, true), t);
            }
        }
        let body = if self.peek().is_some() {
            self.expr().and_then(|e| self.end().map(|_| vec![Stmt::Expr(e)]))
        } else {
            self.block(indent + 1)
        };
        self.locals = None;
        let body = body?;
        if body.is_empty() {
            return Err(self.err(&format!("function '{name}' has an empty body")));
        }
        let params = params.into_iter().zip(slots).map(|((p, d), s)| (p, s, d)).collect();
        self.funcs.insert(name.clone(), self.defs.len());
        self.defs.push(Func { name, params, body });
        Ok(())
    }

    /// `[a, b] = ...` (vs a tuple literal like a function's `[a, b]` return value)
    fn is_tuple_assign(&self) -> bool {
        let mut depth = 0;
        for (k, t) in self.toks.iter().enumerate().skip(self.ti) {
            match t {
                Tok::Op("[" | "(") => depth += 1,
                Tok::Op("]" | ")") => {
                    depth -= 1;
                    if depth == 0 {
                        return matches!(self.toks.get(k + 1), Some(Tok::Op("=" | ":=")));
                    }
                }
                _ => {}
            }
        }
        false
    }

    fn tuple(&mut self) -> Result<Stmt, String> {
        self.expect("[")?;
        let mut names = vec![self.ident_name()?];
        while self.eat(",") {
            names.push(self.ident_name()?);
        }
        self.expect("]")?;
        let reassign = self.eat(":=");
        if !reassign {
            self.expect("=")?;
        }
        let e = self.expr()?;
        let mut slots = vec![];
        for n in &names {
            slots.push(if reassign {
                self.lookup(n).ok_or_else(|| self.err(&format!("'{n}' must be declared before it is reassigned")))?
            } else {
                self.declare(n, false)
            });
        }
        Ok(Stmt::Tuple(slots, e))
    }

    /// Right-hand side of an assignment: also allows `if`/`switch` expressions spanning the next lines.
    fn rhs(&mut self, indent: usize) -> Result<Expr, String> {
        if self.peek_id("if") {
            self.ti += 1;
            return Ok(Expr::Cond(Box::new(self.if_rest(indent)?)));
        }
        if self.peek_id("switch") {
            self.ti += 1;
            return Ok(Expr::Cond(Box::new(self.switch_rest(indent)?)));
        }
        self.expr()
    }

    fn assign_or_expr(&mut self, indent: usize) -> Result<Stmt, String> {
        let is_var = self.peek_id("var") || self.peek_id("varip");
        self.ti += is_var as usize;
        let declared_type = self.skip_type();
        if let (Some(Tok::Id(name)), Some(Tok::Op(op))) = (self.peek().cloned(), self.toks.get(self.ti + 1).cloned()) {
            let compound = match op {
                "=" => {
                    self.ti += 2;
                    let e = self.rhs(indent)?;
                    let slot = self.declare(&name, is_var);
                    if let (Some(s), false) = (self.string_value(&e), slot.1) {
                        self.str_consts.insert(slot.0, s);
                    }
                    if let Some(t) = declared_type.or_else(|| object_type(&e)) {
                        self.obj_types.insert(slot, t);
                    }
                    return Ok(Stmt::Decl(slot, e));
                }
                ":=" => Some(None),
                "+=" => Some(Some("+")),
                "-=" => Some(Some("-")),
                "*=" => Some(Some("*")),
                "/=" => Some(Some("/")),
                _ => None,
            };
            if let Some(op) = compound {
                self.ti += 2;
                let slot = self.lookup(&name).ok_or_else(|| self.err(&format!("'{name}' must be declared before it is reassigned")))?;
                self.str_consts.remove(&slot.0);
                return Ok(Stmt::Set(slot, op, self.rhs(indent)?));
            }
        }
        if is_var {
            return Err(self.err("expected a declaration after 'var'"));
        }
        Ok(Stmt::Expr(self.expr()?))
    }

    /// Compile-time string value: a literal, a string constant, or an input.string default.
    pub fn string_value(&self, e: &Expr) -> Option<String> {
        match e {
            Expr::Str(s) => Some(s.clone()),
            Expr::Var((s, false)) => self.str_consts.get(s).cloned(),
            Expr::Call(n, args, id) if n == "input.string" || n == "input.symbol" || n == "input.timeframe" => {
                let chosen = self.overrides.get(id).and_then(|v| self.inputs.iter().find(|d| d.id == *id)?.options.get(v.round().max(0.0) as usize).cloned());
                chosen.or_else(|| arg(args, 0, "defval").and_then(|e| self.string_value(e)))
            }
            _ => None,
        }
    }

    fn expr(&mut self) -> Result<Expr, String> {
        let c = self.binary(0)?;
        if self.eat("?") {
            self.cond += 1;
            let branches = self.expr().and_then(|a| {
                self.expect(":")?;
                Ok((a, self.expr()?))
            });
            self.cond -= 1;
            let (a, b) = branches?;
            return Ok(Expr::Tern(Box::new(c), Box::new(a), Box::new(b)));
        }
        Ok(c)
    }

    fn binary(&mut self, lvl: usize) -> Result<Expr, String> {
        if lvl == LEVELS.len() {
            return self.unary();
        }
        let mut l = self.binary(lvl + 1)?;
        loop {
            let op = match self.peek() {
                Some(Tok::Op(o)) => LEVELS[lvl].iter().find(|x| *x == o),
                Some(Tok::Id(k)) => LEVELS[lvl].iter().find(|x| **x == k.as_str()),
                _ => None,
            };
            let Some(&op) = op else { return Ok(l) };
            self.ti += 1;
            let r = self.binary(lvl + 1)?;
            // string comparisons are resolved now (strings don't exist at runtime)
            if let ("==" | "!=", Some(a), Some(b)) = (op, self.string_value(&l), self.string_value(&r)) {
                l = Expr::Num(b2f((a == b) == (op == "==")));
                continue;
            }
            l = Expr::Bin(op, Box::new(l), Box::new(r));
        }
    }

    fn unary(&mut self) -> Result<Expr, String> {
        if self.peek_id("not") {
            self.ti += 1;
            return Ok(Expr::Un("not", Box::new(self.unary()?)));
        }
        if self.eat("-") {
            return Ok(Expr::Un("-", Box::new(self.unary()?)));
        }
        if self.eat("+") {
            return self.unary();
        }
        let mut e = self.primary()?;
        while self.eat("[") {
            let n = self.expr()?;
            self.expect("]")?;
            e = Expr::Hist(Box::new(e), Box::new(n), self.node());
        }
        Ok(e)
    }

    fn primary(&mut self) -> Result<Expr, String> {
        let t = self.peek().cloned();
        self.ti += 1;
        match t {
            Some(Tok::Num(n)) => Ok(Expr::Num(n)),
            Some(Tok::Str(s)) => Ok(Expr::Str(s)),
            Some(Tok::Op("(")) => {
                let e = self.expr()?;
                self.expect(")")?;
                Ok(e)
            }
            Some(Tok::Op("[")) => {
                let mut es = vec![self.expr()?];
                while self.eat(",") {
                    es.push(self.expr()?);
                }
                self.expect("]")?;
                Ok(Expr::Tuple(es))
            }
            Some(Tok::Id(name)) if matches!(self.peek(), Some(Tok::Op("("))) || self.generic_call() => {
                self.eat("(");
                self.call(name)
            }
            Some(Tok::Id(name)) => self.ident(&name),
            t => Err(self.err(&format!("unexpected {t:?}"))),
        }
    }

    /// `array.new<float>(` : consumes `<float>` and leaves `(` next.
    fn generic_call(&mut self) -> bool {
        let is = matches!(
            (self.toks.get(self.ti), self.toks.get(self.ti + 1), self.toks.get(self.ti + 2), self.toks.get(self.ti + 3)),
            (Some(Tok::Op("<")), Some(Tok::Id(_)), Some(Tok::Op(">")), Some(Tok::Op("(")))
        ) && matches!(self.toks.get(self.ti - 1), Some(Tok::Id(n)) if n.ends_with(".new"));
        if is {
            self.ti += 3;
        }
        is
    }

    fn call(&mut self, name: String) -> Result<Expr, String> {
        if let Some(&f) = self.funcs.get(&name) {
            let args = self.args()?;
            return Ok(Expr::UCall(f, args, self.node()));
        }
        let mut name = normalize(&name);
        if name == "array.new" {
            name.push_str("_float"); // array.new<type>: values are numbers here
        }
        if !is_builtin(&name) {
            // method call on a variable: `a.push(x)` -> array.push(a, x)
            if let Some((obj, method)) = name.rsplit_once('.') {
                if let Some(slot) = self.lookup(obj) {
                    let spaces = match self.obj_types.get(&slot) {
                        Some(t) => vec![*t],
                        None => method_namespaces(),
                    };
                    if let Some(ns) = spaces.into_iter().find(|ns| is_builtin(&format!("{ns}.{method}"))) {
                        let mut args = vec![Arg { name: None, e: Expr::Var(slot) }];
                        args.extend(self.args()?);
                        return Ok(Expr::Call(format!("{ns}.{method}"), args, self.node()));
                    }
                }
            }
            return Err(self.err(&format!("unknown or unsupported function '{name}'")));
        }
        if self.cond > 0 && name.starts_with("ta.") {
            // Same caveat TradingView's compiler warns about: the call only updates on bars where
            // this branch runs, so its history (and value) differs from calling it every bar.
            self.warnings.push(self.err(&format!("{name} is called inside an if/loop/switch/ternary branch, so it only updates when that branch runs and can return na or stale values. Assign it to a variable at the top level instead.")));
        }
        let args = self.args()?;
        if name == "request.security" {
            return self.security(args);
        }
        let id = self.node();
        let kind = match name.as_str() {
            "input.int" => Some("int"),
            "input" | "input.float" | "input.price" => Some("float"),
            "input.bool" => Some("bool"),
            _ => None,
        };
        let title = |p: &Self| arg(&args, 1, "title").and_then(|e| p.string_value(e)).unwrap_or_else(|| format!("Input {}", p.inputs.len() + 1));
        if let (Some(kind), Some(defval)) = (kind, arg(&args, 0, "defval").and_then(literal)) {
            let num = |n: &str| arg(&args, usize::MAX, n).and_then(literal);
            let title = title(self);
            self.inputs.push(InputDef { id, title, kind, defval, min: num("minval"), max: num("maxval"), step: num("step"), options: vec![] });
        } else if name == "input.string" {
            let options: Vec<String> = match arg(&args, usize::MAX, "options") {
                Some(Expr::Tuple(xs)) => xs.iter().filter_map(|e| self.string_value(e)).collect(),
                _ => vec![],
            };
            let def = arg(&args, 0, "defval").and_then(|e| self.string_value(e));
            if let (true, Some(k)) = (options.len() > 1, def.and_then(|d| options.iter().position(|o| *o == d))) {
                let title = title(self);
                let n = options.len() as f64;
                self.inputs.push(InputDef { id, title, kind: "string", defval: k as f64, min: Some(0.0), max: Some(n - 1.0), step: Some(1.0), options });
            }
        }
        Ok(Expr::Call(name, args, id))
    }

    fn security(&mut self, mut args: Vec<Arg>) -> Result<Expr, String> {
        let text = |p: &Self, pos: usize, name: &str| arg(&args, pos, name).and_then(|e| p.string_value(e));
        let sym = text(self, 0, "symbol").ok_or_else(|| self.err("request.security: the symbol must be a constant string (e.g. syminfo.tickerid)"))?;
        let tf_raw = text(self, 1, "timeframe").ok_or_else(|| self.err("request.security: the timeframe must be a constant string"))?;
        let tf = norm_tf(&tf_raw).ok_or_else(|| self.err(&format!("request.security: timeframe '{tf_raw}' is not available (use 1, 5, 15, 60, 240, D, W or M)")))?;
        if tf_seconds(tf) < tf_seconds(&self.chart.tf) {
            return Err(self.err(&format!("request.security: '{tf_raw}' is lower than the chart timeframe; lower-timeframe requests aren't supported")));
        }
        let flag = |name: &str| arg(&args, 99, name).and_then(literal).is_some_and(|v| v != 0.0);
        let (lookahead, gaps) = (flag("lookahead"), flag("gaps"));
        let pos = args.iter().position(|a| a.name.as_deref() == Some("expression")).or_else(|| {
            args.iter().enumerate().filter(|(_, a)| a.name.is_none()).nth(2).map(|(k, _)| k)
        });
        let expr = pos.map(|k| args.swap_remove(k).e).ok_or_else(|| self.err("request.security: missing expression"))?;
        if !self.securities.contains(&(sym.clone(), tf.to_string())) {
            self.securities.push((sym.clone(), tf.to_string()));
        }
        Ok(Expr::Security(Box::new(Security { sym, tf, expr, lookahead, gaps, id: self.node() })))
    }

    fn ident(&self, name: &str) -> Result<Expr, String> {
        if let Some(s) = self.lookup(name) {
            return Ok(Expr::Var(s));
        }
        let secs = tf_seconds(&self.chart.tf);
        // TradingView spelling: minutes as a number ("3", "240"), then "D" / "W" / "M"
        let tv_tf = match secs {
            s if s < 86_400 => (s / 60).to_string(),
            86_400 => "D".into(),
            604_800 => "W".into(),
            _ => "M".into(),
        };
        Ok(match name {
            "open" => Expr::Src(Src::Open),
            "high" => Expr::Src(Src::High),
            "low" => Expr::Src(Src::Low),
            "close" => Expr::Src(Src::Close),
            "volume" => Expr::Src(Src::Volume),
            "hl2" => Expr::Src(Src::Hl2),
            "hlc3" => Expr::Src(Src::Hlc3),
            "ohlc4" => Expr::Src(Src::Ohlc4),
            "time" => Expr::Src(Src::Time),
            "bar_index" => Expr::Src(Src::BarIndex),
            "true" => Expr::Num(1.0),
            "false" => Expr::Num(0.0),
            "na" => Expr::Na,
            "strategy.position_size" => Expr::Ctx("position_size"),
            "strategy.position_avg_price" => Expr::Ctx("avg_price"),
            "strategy.equity" => Expr::Ctx("equity"),
            "strategy.initial_capital" => Expr::Ctx("initial_capital"),
            "strategy.opentrades" => Expr::Ctx("open_trades"),
            "strategy.closedtrades" => Expr::Ctx("closed_trades"),
            "strategy.netprofit" => Expr::Ctx("net_profit"),
            "strategy.openprofit" => Expr::Ctx("open_profit"),
            "strategy.grossprofit" => Expr::Ctx("gross_profit"),
            "strategy.grossloss" => Expr::Ctx("gross_loss"),
            "strategy.wintrades" => Expr::Ctx("win_trades"),
            "strategy.losstrades" => Expr::Ctx("loss_trades"),
            "syminfo.mintick" => Expr::Ctx("mintick"),
            "syminfo.pointvalue" => Expr::Ctx("pointvalue"),
            "syminfo.timezone" => Expr::Str(self.chart.tz.clone().unwrap_or_else(|| "UTC".into())),
            // number formats for str.tostring: "#MINTICK" = the symbol's price precision
            "format.mintick" | "format.price" => Expr::Str("#MINTICK".into()),
            "format.percent" => Expr::Str("percent".into()),
            "format.volume" => Expr::Str("#.##".into()),
            "format.inherit" => Expr::Str(String::new()),
            "syminfo.tickerid" | "syminfo.ticker" => Expr::Str(self.chart.symbol.clone()),
            "timeframe.period" => Expr::Str(tv_tf),
            "timeframe.multiplier" => Expr::Num(if secs < 86_400 { (secs / 60) as f64 } else { 1.0 }),
            "timeframe.isintraday" | "timeframe.isminutes" => Expr::Num(b2f(secs < 86_400)),
            "timeframe.isdaily" | "timeframe.isdwm" => Expr::Num(b2f(secs >= 86_400)),
            "timeframe.isweekly" | "timeframe.ismonthly" | "timeframe.isseconds" | "timeframe.isticks" => Expr::Num(0.0),
            "dayofweek.sunday" => Expr::Num(1.0),
            "dayofweek.monday" => Expr::Num(2.0),
            "dayofweek.tuesday" => Expr::Num(3.0),
            "dayofweek.wednesday" => Expr::Num(4.0),
            "dayofweek.thursday" => Expr::Num(5.0),
            "dayofweek.friday" => Expr::Num(6.0),
            "dayofweek.saturday" => Expr::Num(7.0),
            // bar-state and time values are evaluated like argument-less calls
            n if n.starts_with("barstate.")
                || matches!(n, "last_bar_index" | "year" | "month" | "dayofmonth" | "dayofweek" | "hour" | "minute" | "second" | "weekofyear") =>
            {
                Expr::Call(n.into(), vec![], 0)
            }
            "if" | "switch" => return Err(self.err("if/switch expressions must be the right-hand side of an assignment")),
            n => match constant(n) {
                Some(v) => Expr::Num(v),
                None if n.starts_with("color.") => {
                    return Err(self.err(&format!(
                        "'{n}' is not a Pine color (TradingView rejects it too). Built-in colors: aqua, black, blue, fuchsia, gray, green, lime, maroon, navy, olive, orange, purple, red, silver, teal, white, yellow"
                    )))
                }
                None => return Err(self.err(&format!("unknown identifier '{n}'"))),
            },
        })
    }

    fn args(&mut self) -> Result<Vec<Arg>, String> {
        let mut out = vec![];
        if self.eat(")") {
            return Ok(out);
        }
        loop {
            let name = match (self.toks.get(self.ti), self.toks.get(self.ti + 1)) {
                (Some(Tok::Id(n)), Some(Tok::Op("="))) => Some(n.clone()),
                _ => None,
            };
            self.ti += if name.is_some() { 2 } else { 0 };
            out.push(Arg { name, e: self.expr()? });
            if !self.eat(",") {
                self.expect(")")?;
                return Ok(out);
            }
        }
    }
}

/// Object type produced by a constructor call, for method-call resolution.
fn object_type(e: &Expr) -> Option<&'static str> {
    let Expr::Call(n, ..) = e else { return None };
    match n.split_once('.')?.0 {
        "array" if n.contains("new") || n.ends_with("from") || n.ends_with("copy") || n.ends_with("slice") => Some("array"),
        "line" if n.ends_with(".new") || n.ends_with(".copy") => Some("line"),
        "table" if n.ends_with(".new") => Some("table"),
        "label" if n.ends_with(".new") || n.ends_with(".copy") => Some("label"),
        "box" if n.ends_with(".new") || n.ends_with(".copy") => Some("box"),
        _ => None,
    }
}
