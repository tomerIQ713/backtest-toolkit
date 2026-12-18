//! Built-in namespaces: constants and colors, strategy.*, ta.*, math.*, arrays, drawings
//! (line/label/box), plot/plotshape, time, formatting and logs.
use super::parse::{arg, b2f, literal, Arg, Expr};
use super::*;
use crate::engine::{ExitSpec, Price};
use serde::Serialize;
use std::collections::VecDeque;

// ---------- names ----------

const FUNCS: &[&str] = &[
    "strategy", "indicator", "plot", "plotshape", "plotchar", "bgcolor", "hline", "fill", "alertcondition", "barcolor", "alert",
    "color.new", "color.rgb", "color.r", "color.g", "color.b", "color.t",
    "input", "input.int", "input.float", "input.bool", "input.source", "input.color", "input.price", "input.string", "input.symbol",
    "input.timeframe", "input.session", "input.text_area",
    "int", "float", "bool", "nz", "na", "fixnan", "math.abs", "math.max", "math.min", "math.avg", "math.round", "math.sqrt", "math.log", "math.log10", "math.exp",
    "math.pow", "math.floor", "math.ceil", "math.sign", "log.info", "log.warning", "log.error", "str.format", "str.tostring", "runtime.error",
    "year", "month", "dayofmonth", "dayofweek", "hour", "minute", "second", "weekofyear",
    "barstate.isfirst", "barstate.islast", "barstate.isconfirmed", "barstate.ishistory", "barstate.isrealtime", "barstate.isnew", "last_bar_index",
    "strategy.entry", "strategy.order", "strategy.close", "strategy.close_all", "strategy.exit", "strategy.cancel", "strategy.cancel_all",
    "strategy.closedtrades.profit", "strategy.closedtrades.profit_percent", "strategy.closedtrades.entry_price", "strategy.closedtrades.exit_price",
    "strategy.closedtrades.entry_time", "strategy.closedtrades.exit_time", "strategy.closedtrades.entry_bar_index",
    "strategy.closedtrades.exit_bar_index", "strategy.closedtrades.size", "strategy.closedtrades.commission",
    "strategy.closedtrades.entry_id", "strategy.closedtrades.exit_id",
    "strategy.opentrades.profit", "strategy.opentrades.profit_percent", "strategy.opentrades.entry_price", "strategy.opentrades.entry_time",
    "strategy.opentrades.entry_bar_index", "strategy.opentrades.size", "strategy.opentrades.commission", "strategy.opentrades.entry_id",
    "ta.sma", "ta.ema", "ta.rma", "ta.wma", "ta.rsi", "ta.atr", "ta.stdev", "ta.highest", "ta.lowest", "ta.crossover", "ta.crossunder",
    "ta.cross", "ta.change", "ta.tr", "ta.macd", "ta.bb", "request.security",
    "array.new_float", "array.new_int", "array.new_bool", "array.new_color", "array.new_line", "array.new_label", "array.new_box",
    "array.from", "array.copy", "array.slice", "array.size", "array.get", "array.set", "array.push", "array.pop", "array.shift",
    "array.unshift", "array.insert", "array.remove", "array.clear", "array.first", "array.last", "array.sum", "array.avg",
    "array.min", "array.max", "array.median", "array.stdev", "array.variance", "array.range", "array.includes", "array.indexof",
    "array.lastindexof", "array.sort", "array.reverse", "array.concat", "array.fill", "array.join",
    "line.new", "line.set_x1", "line.set_y1", "line.set_x2", "line.set_y2", "line.set_xy1", "line.set_xy2", "line.set_color",
    "line.set_width", "line.set_style", "line.set_extend", "line.get_x1", "line.get_y1", "line.get_x2", "line.get_y2",
    "line.get_price", "line.delete", "line.copy",
    "label.new", "label.set_x", "label.set_y", "label.set_xy", "label.set_text", "label.set_color", "label.set_textcolor",
    "label.set_style", "label.set_size", "label.set_yloc", "label.get_x", "label.get_y", "label.delete", "label.copy",
    "box.new", "box.set_left", "box.set_top", "box.set_right", "box.set_bottom", "box.set_lefttop", "box.set_rightbottom",
    "box.set_bgcolor", "box.set_border_color", "box.set_border_width", "box.set_extend", "box.set_text", "box.set_text_color",
    "box.get_left", "box.get_top", "box.get_right", "box.get_bottom", "box.delete", "box.copy",
    "table.new", "table.cell", "table.cell_set_text", "table.cell_set_bgcolor", "table.cell_set_text_color", "table.cell_set_text_size",
    "table.cell_set_text_halign", "table.clear", "table.delete", "table.merge_cells", "table.set_position", "table.set_bgcolor",
    "table.set_border_color", "table.set_border_width", "table.set_frame_color", "table.set_frame_width",
];

pub(super) fn is_builtin(name: &str) -> bool {
    FUNCS.contains(&name)
}

/// Namespaces tried for `obj.method()` when the variable's type is unknown.
pub(super) fn method_namespaces() -> Vec<&'static str> {
    vec!["array", "line", "label", "box", "table"]
}

/// Colors are numbers here: 0xRRGGBBAA.
pub(super) fn rgba(r: u32, g: u32, b: u32, a: u32) -> f64 {
    (((r & 255) << 24) | ((g & 255) << 16) | ((b & 255) << 8) | (a & 255)) as f64
}
fn channels(c: f64) -> [u32; 4] {
    let v = c as u32;
    [v >> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255]
}
pub fn css(c: f64) -> Option<String> {
    if c.is_nan() {
        return None;
    }
    let [r, g, b, a] = channels(c);
    Some(format!("rgba({r},{g},{b},{:.3})", a as f64 / 255.0))
}
fn hex(h: u32) -> f64 {
    rgba(h >> 16, (h >> 8) & 255, h & 255, 255)
}
const BLUE: u32 = 0x2196F3;

/// Built-in constants (enum-like namespaces). Purely cosmetic ones are na.
pub(super) fn constant(name: &str) -> Option<f64> {
    const COLORS: &[(&str, u32)] = &[
        ("aqua", 0x00BCD4), ("black", 0x363A45), ("blue", BLUE), ("fuchsia", 0xE040FB), ("gray", 0x787B86), ("green", 0x4CAF50),
        ("lime", 0x00E676), ("maroon", 0x880E4F), ("navy", 0x311B92), ("olive", 0x808000), ("orange", 0xFF9800), ("purple", 0x9C27B0),
        ("red", 0xFF5252), ("silver", 0xB2B5BE), ("teal", 0x00897B), ("white", 0xFFFFFF), ("yellow", 0xFFEB3B),
    ];
    const ENUMS: &[(&str, &[&str])] = &[
        ("shape", &["", "xcross", "cross", "triangleup", "triangledown", "flag", "circle", "arrowup", "arrowdown", "labelup", "labeldown", "square", "diamond"]),
        ("location", &["", "abovebar", "belowbar", "top", "bottom", "absolute"]),
        ("size", &["auto", "tiny", "small", "normal", "large", "huge"]),
        ("extend", &["none", "right", "left", "both"]),
        ("xloc", &["bar_index", "bar_time"]),
        ("yloc", &["price", "abovebar", "belowbar"]),
        ("line", &["style_solid", "style_dotted", "style_dashed", "style_arrow_left", "style_arrow_right", "style_arrow_both"]),
        ("label", &["style_label_down", "style_label_up", "style_label_left", "style_label_right", "style_label_center", "style_none"]),
        ("plot", &["style_line", "style_linebr", "style_histogram", "style_columns", "style_circles", "style_cross", "style_area", "style_stepline", "style_areabr", "style_steplinebr"]),
        ("barmerge", &["gaps_off", "gaps_on"]),
        ("order", &["ascending", "descending"]),
        ("position", &["top_left", "top_center", "top_right", "middle_left", "middle_center", "middle_right", "bottom_left", "bottom_center", "bottom_right"]),
        ("text", &["align_left", "align_center", "align_right", "align_top", "align_bottom", "wrap_auto", "wrap_none"]),
        ("dayofweek", &["", "sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]),
    ];
    let (ns, item) = name.split_once('.')?;
    if ns == "color" {
        return COLORS.iter().find(|(n, _)| *n == item).map(|(_, h)| hex(*h));
    }
    let v = match (ns, item) {
        ("strategy", "long") => 1.0,
        ("strategy", "short") => -1.0,
        ("strategy", "fixed" | "commission.percent") => 0.0,
        ("strategy", "cash" | "commission.cash_per_contract") => 1.0,
        ("strategy", "percent_of_equity" | "commission.cash_per_order") => 2.0,
        ("barmerge", "lookahead_off") => 0.0,
        ("barmerge", "lookahead_on") => 1.0,
        ("math", "pi") => std::f64::consts::PI,
        ("math", "e") => std::f64::consts::E,
        ("math", "phi") => 1.618_033_988_749_895,
        ("label", s) if s.starts_with("style_") => ENUMS[7].1.iter().position(|x| *x == s).unwrap_or(0) as f64,
        _ => match ENUMS.iter().find(|(n, _)| *n == ns).and_then(|(_, items)| items.iter().position(|x| *x == item)) {
            Some(k) => k as f64,
            None if matches!(ns, "display" | "text" | "font" | "hline" | "format" | "scale" | "adjustment" | "currency") => NA,
            None => return None,
        },
    };
    Some(v)
}

// ---------- formatting ----------

/// Number formatting for logs: Java-style patterns as used by str.format/str.tostring ("#.##", "0.00", "integer", "percent").
pub(super) fn fmt_num(v: f64, pattern: Option<&str>) -> String {
    if v.is_nan() {
        return "NaN".into();
    }
    let fixed = |v: f64, max: usize, min: usize| {
        let s = format!("{v:.max$}");
        let Some((int, frac)) = s.split_once('.') else { return s };
        let trimmed = frac.trim_end_matches('0');
        let frac = if trimmed.len() < min { &frac[..min] } else { trimmed };
        if frac.is_empty() { int.to_string() } else { format!("{int}.{frac}") }
    };
    match pattern.map(str::trim) {
        None | Some("") => {
            if v.fract() == 0.0 && v.abs() < 1e15 { format!("{}", v as i64) } else { format!("{v}") }
        }
        Some("integer") => format!("{}", v.round() as i64),
        Some("percent") => format!("{}%", (v * 100.0).round() as i64),
        Some(p) => {
            let frac = p.split_once('.').map_or("", |(_, f)| f);
            fixed(v, frac.len(), frac.chars().filter(|c| *c == '0').count())
        }
    }
}

/// A str.format argument.
pub(super) enum Val {
    Num(f64),
    Text(String),
}

/// `{0}`, `{1,number,#.##}` placeholders (Java MessageFormat, as in Pine's str.format).
pub(super) fn format_msg(fmt: &str, vals: &[Val]) -> String {
    let mut out = String::new();
    let mut rest = fmt;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let Some(close) = rest[open..].find('}') else { break };
        let spec = &rest[open + 1..open + close];
        let mut parts = spec.splitn(3, ',');
        let idx = parts.next().and_then(|s| s.trim().parse::<usize>().ok());
        let pattern = match (parts.next(), parts.next()) {
            (Some(_), Some(p)) => Some(p),
            (Some(kind), None) if kind.trim() != "number" => Some(kind),
            _ => None,
        };
        match idx.and_then(|k| vals.get(k)) {
            Some(Val::Num(v)) => out.push_str(&fmt_num(*v, pattern)),
            Some(Val::Text(t)) => out.push_str(t),
            None => out.push_str(&rest[open..=open + close]),
        }
        rest = &rest[open + close + 1..];
    }
    out.push_str(rest);
    out
}

/// Seconds to add to a UTC time to get the wall clock in `tz`: an IANA name ("America/New_York",
/// DST-aware) or a fixed offset ("UTC", "GMT+2", "UTC-5:30").
pub(super) fn tz_offset(utc: i64, tz: &str) -> Result<i64, String> {
    use chrono::{Offset, TimeZone};
    let t = tz.trim();
    let upper = t.to_ascii_uppercase();
    if let Some(rest) = upper.strip_prefix("UTC").or_else(|| upper.strip_prefix("GMT")) {
        if rest.is_empty() {
            return Ok(0);
        }
        let sign = match rest.as_bytes()[0] {
            b'+' => 1,
            b'-' => -1,
            _ => return Err(format!("unknown timezone '{t}'")),
        };
        let (h, m) = rest[1..].split_once(':').unwrap_or((&rest[1..], "0"));
        let (h, m): (i64, i64) = (h.parse().map_err(|_| format!("bad timezone '{t}'"))?, m.parse().map_err(|_| format!("bad timezone '{t}'"))?);
        return Ok(sign * (h * 3600 + m * 60));
    }
    let zone: chrono_tz::Tz = t.parse().map_err(|_| format!("unknown timezone '{t}'"))?;
    let dt = chrono::DateTime::from_timestamp(utc, 0).ok_or("time out of range")?;
    Ok(zone.offset_from_utc_datetime(&dt.naive_utc()).fix().local_minus_utc() as i64)
}

/// Decimal places of a tick size (0.25 -> 2, 0.1 -> 1, 1 -> 0).
fn tick_decimals(tick: f64) -> usize {
    let s = format!("{tick}");
    s.split_once('.').map_or(0, |(_, f)| f.len())
}

/// Unix seconds -> (year, month, day), civil-from-days (H. Hinnant).
fn civil(t: i64) -> (i64, i64, i64) {
    let z = t.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + (m <= 2) as i64, m, d)
}

// ---------- drawings ----------

#[derive(Clone)]
pub(super) struct LineObj {
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    xtime: bool,
    extend: usize,
    color: f64,
    style: usize,
    width: f64,
}
#[derive(Clone)]
pub(super) struct LabelObj {
    x: f64,
    y: f64,
    xtime: bool,
    yloc: usize,
    text: String,
    color: f64,
    textcolor: f64,
    style: usize,
    size: usize,
}
#[derive(Clone)]
pub(super) struct BoxObj {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
    xtime: bool,
    border: f64,
    bg: f64,
    width: f64,
    extend: usize,
    text: String,
    textcolor: f64,
}

/// Drawing objects of one kind, with Pine's "keep the last N" garbage collection.
pub(super) struct Store<T> {
    items: Vec<Option<T>>,
    alive: VecDeque<usize>,
}
impl<T: Clone> Store<T> {
    pub fn new() -> Self {
        Store { items: vec![], alive: VecDeque::new() }
    }
    fn add(&mut self, x: T, max: usize) -> f64 {
        self.items.push(Some(x));
        self.alive.push_back(self.items.len() - 1);
        while self.alive.len() > max.max(1) {
            let old = self.alive.pop_front().unwrap();
            self.items[old] = None;
        }
        (self.items.len() - 1) as f64
    }
    fn get(&mut self, h: f64) -> Option<&mut T> {
        if h.is_nan() || h < 0.0 {
            return None;
        }
        self.items.get_mut(h as usize).and_then(|x| x.as_mut())
    }
    fn delete(&mut self, h: f64) {
        if let Some(slot) = (!h.is_nan() && h >= 0.0).then(|| self.items.get_mut(h as usize)).flatten() {
            *slot = None;
            self.alive.retain(|&k| k != h as usize);
        }
    }
    fn live(&self) -> impl Iterator<Item = &T> {
        self.items.iter().flatten()
    }
}

#[derive(Serialize)]
pub struct LineOut {
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    pub color: Option<String>,
    pub width: f64,
    pub style: &'static str,
    pub extend: &'static str,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelOut {
    pub x: f64,
    pub y: f64,
    pub text: String,
    pub color: Option<String>,
    pub text_color: Option<String>,
    pub style: &'static str,
    pub size: usize,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxOut {
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    pub border: Option<String>,
    pub bg: Option<String>,
    pub width: f64,
    pub extend: &'static str,
    pub text: String,
    pub text_color: Option<String>,
}
#[derive(Clone)]
pub(super) struct Cell {
    text: String,
    bg: f64,
    color: f64,
    size: usize,
    halign: usize,
}
#[derive(Clone)]
pub(super) struct TableObj {
    position: usize,
    cols: usize,
    rows: usize,
    bg: f64,
    frame: f64,
    frame_width: f64,
    border: f64,
    border_width: f64,
    cells: Vec<Option<Cell>>,
    /// merged ranges: (start col, start row, end col, end row)
    merges: Vec<(usize, usize, usize, usize)>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CellOut {
    pub text: String,
    pub bg: Option<String>,
    pub color: Option<String>,
    pub size: usize,
    pub align: &'static str,
    pub colspan: usize,
    pub rowspan: usize,
    /// covered by a merged cell
    pub hidden: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableOut {
    pub position: &'static str,
    pub bg: Option<String>,
    pub frame: Option<String>,
    pub frame_width: f64,
    pub border: Option<String>,
    pub border_width: f64,
    /// rows of cells
    pub cells: Vec<Vec<CellOut>>,
}

#[derive(Serialize, Default)]
pub struct Drawings {
    pub lines: Vec<LineOut>,
    pub labels: Vec<LabelOut>,
    pub boxes: Vec<BoxOut>,
    pub tables: Vec<TableOut>,
}

const POSITION: [&str; 9] = ["top_left", "top_center", "top_right", "middle_left", "middle_center", "middle_right", "bottom_left", "bottom_center", "bottom_right"];
const ALIGN: [&str; 3] = ["left", "center", "right"];

const EXTEND: [&str; 4] = ["none", "right", "left", "both"];
const LINE_STYLE: [&str; 6] = ["solid", "dotted", "dashed", "arrow_left", "arrow_right", "arrow_both"];
const LABEL_STYLE: [&str; 6] = ["down", "up", "left", "right", "center", "none"];

/// x (bar index or time in ms) -> fractional bar index into `bars`.
fn bar_x(bars: &[Bar], x: f64, xtime: bool) -> f64 {
    if !xtime {
        return x;
    }
    let t = x / 1000.0;
    let k = bars.partition_point(|b| (b.utc() as f64) < t);
    if k < bars.len() {
        return k as f64;
    }
    let n = bars.len();
    let step = if n > 1 { (bars[n - 1].utc() - bars[n - 2].utc()) as f64 } else { 1.0 };
    (n - 1) as f64 + (t - bars[n - 1].utc() as f64) / step
}

impl Pine {
    /// Final state of the script's drawings, x in bar indices for the chart.
    pub fn drawings(&self, bars: &[Bar]) -> Drawings {
        let ext = |e: usize| EXTEND[e.min(3)];
        Drawings {
            lines: self
                .lines
                .live()
                .map(|l| LineOut {
                    x1: bar_x(bars, l.x1, l.xtime),
                    y1: l.y1,
                    x2: bar_x(bars, l.x2, l.xtime),
                    y2: l.y2,
                    color: css(l.color),
                    width: l.width,
                    style: LINE_STYLE[l.style.min(5)],
                    extend: ext(l.extend),
                })
                .collect(),
            labels: self
                .labels
                .live()
                .map(|l| {
                    let x = bar_x(bars, l.x, l.xtime);
                    let bar = bars.get(x.round().max(0.0) as usize);
                    let y = match (l.yloc, bar) {
                        (1, Some(b)) => b.high,
                        (2, Some(b)) => b.low,
                        _ => l.y,
                    };
                    let style = match l.yloc {
                        1 => "down",
                        2 => "up",
                        _ => LABEL_STYLE[l.style.min(5)],
                    };
                    LabelOut { x, y, text: l.text.clone(), color: css(l.color), text_color: css(l.textcolor), style, size: l.size }
                })
                .collect(),
            boxes: self
                .boxes
                .live()
                .map(|b| BoxOut {
                    x1: bar_x(bars, b.left, b.xtime),
                    y1: b.top,
                    x2: bar_x(bars, b.right, b.xtime),
                    y2: b.bottom,
                    border: css(b.border),
                    bg: css(b.bg),
                    width: b.width,
                    extend: ext(b.extend),
                    text: b.text.clone(),
                    text_color: css(b.textcolor),
                })
                .collect(),
            tables: self
                .tables
                .live()
                .map(|t| {
                    let cells = (0..t.rows)
                        .map(|r| {
                            (0..t.cols)
                                .map(|c| {
                                    let merge = t.merges.iter().find(|m| c >= m.0 && c <= m.2 && r >= m.1 && r <= m.3);
                                    let (colspan, rowspan, hidden) = match merge {
                                        Some(m) if (m.0, m.1) == (c, r) => (m.2 - m.0 + 1, m.3 - m.1 + 1, false),
                                        Some(_) => (1, 1, true),
                                        None => (1, 1, false),
                                    };
                                    let cell = t.cells[r * t.cols + c].as_ref();
                                    CellOut {
                                        text: cell.map(|x| x.text.clone()).unwrap_or_default(),
                                        bg: cell.and_then(|x| css(x.bg)),
                                        color: cell.and_then(|x| css(x.color)),
                                        size: cell.map_or(0, |x| x.size),
                                        align: ALIGN[cell.map_or(1, |x| x.halign).min(2)],
                                        colspan,
                                        rowspan,
                                        hidden,
                                    }
                                })
                                .collect()
                        })
                        .collect();
                    TableOut {
                        position: POSITION[t.position.min(8)],
                        bg: css(t.bg),
                        frame: css(t.frame),
                        frame_width: t.frame_width,
                        border: css(t.border),
                        border_width: t.border_width,
                        cells,
                    }
                })
                .collect(),
        }
    }

    // ---------- argument helpers ----------

    pub(super) fn req(&mut self, args: &[Arg], pos: usize, name: &str, env: &mut Env) -> Result<f64, String> {
        let e = arg(args, pos, name).ok_or(format!("missing argument '{name}'"))?;
        self.eval(e, env)
    }
    /// Optional numeric arg; na counts as absent.
    pub(super) fn opt(&mut self, args: &[Arg], pos: usize, name: &str, env: &mut Env) -> Result<Option<f64>, String> {
        Ok(match arg(args, pos, name) {
            Some(e) => Some(self.eval(e, env)?).filter(|v| !v.is_nan()),
            None => None,
        })
    }
    /// Optional numeric arg keeping na (e.g. `color = na` means transparent).
    fn raw(&mut self, args: &[Arg], pos: usize, name: &str, default: f64, env: &mut Env) -> Result<f64, String> {
        match arg(args, pos, name) {
            Some(e) => self.eval(e, env),
            None => Ok(default),
        }
    }
    fn when(&mut self, args: &[Arg], env: &mut Env) -> Result<bool, String> {
        Ok(self.opt(args, 99, "when", env)?.is_none_or(truthy))
    }
    fn text_arg(&mut self, args: &[Arg], pos: usize, name: &str, env: &mut Env) -> Result<Option<String>, String> {
        match arg(args, pos, name) {
            Some(e) => self.text(e, env).map(Some),
            None => Ok(None),
        }
    }
    fn warn_once(&mut self, msg: &str) {
        if !self.warnings.iter().any(|w| w == msg) {
            self.warnings.push(msg.into());
        }
    }

    // ---------- strings ----------

    pub(super) fn is_text(&self, e: &Expr) -> bool {
        match e {
            Expr::Str(_) => true,
            Expr::Var((s, false)) => self.str_consts.contains_key(s),
            Expr::Var((s, true)) => self.str_locals.contains_key(&(self.frame, *s)),
            Expr::Call(n, ..) => n.starts_with("str.") || n == "array.join" || n.ends_with("_id"),
            Expr::Bin("+", a, b) => self.is_text(a) || self.is_text(b),
            Expr::Tern(_, a, b) => self.is_text(a) || self.is_text(b),
            _ => false,
        }
    }
    /// Renders a string expression (labels, logs, order ids, runtime.error).
    pub(super) fn text(&mut self, e: &Expr, env: &mut Env) -> Result<String, String> {
        Ok(match e {
            Expr::Str(s) => s.clone(),
            Expr::Var((s, false)) if self.str_consts.contains_key(s) => self.str_consts[s].clone(),
            Expr::Var((s, true)) if self.str_locals.contains_key(&(self.frame, *s)) => self.str_locals[&(self.frame, *s)].clone(),
            Expr::Bin("+", a, b) if self.is_text(e) => self.text(a, env)? + &self.text(b, env)?,
            Expr::Call(n, args, _) if n == "str.format" => self.format(args, env)?,
            Expr::Tern(c, a, b) if self.is_text(e) => {
                let branch = if truthy(self.eval(c, env)?) { a } else { b };
                self.text(branch, env)?
            }
            Expr::Call(n, args, _) if n == "str.tostring" => {
                let v = self.req(args, 0, "value", env)?;
                let pattern = self.text_arg(args, 1, "format", env)?.map(|p| {
                    if p == "#MINTICK" {
                        format!("0.{}", "0".repeat(tick_decimals(env.ctx.mintick)))
                    } else {
                        p
                    }
                });
                fmt_num(v, pattern.as_deref())
            }
            Expr::Call(n, args, _) if n.ends_with("_id") && n.starts_with("strategy.") => {
                let k = self.req(args, 0, "trade_num", env)?;
                let k = if k >= 0.0 { k as usize } else { usize::MAX };
                let c = env.ctx;
                match n.as_str() {
                    "strategy.closedtrades.entry_id" => c.closed.get(k).map(|t| t.entry_signal.clone()),
                    "strategy.closedtrades.exit_id" => c.closed.get(k).map(|t| t.exit_signal.clone()),
                    _ => c.open.get(k).map(|t| t.id.clone()),
                }
                .unwrap_or_default()
            }
            Expr::Call(n, args, _) if n == "array.join" => {
                let h = self.req(args, 0, "id", env)?;
                let sep = self.text_arg(args, 1, "separator", env)?.unwrap_or_default();
                let a = self.array(h, "array.join")?;
                self.arrays[a].iter().map(|v| fmt_num(*v, None)).collect::<Vec<_>>().join(&sep)
            }
            e => fmt_num(self.eval(e, env)?, None),
        })
    }
    fn format(&mut self, args: &[Arg], env: &mut Env) -> Result<String, String> {
        let (fmt, rest) = args.split_first().ok_or("str.format needs a format string")?;
        let fmt = self.text(&fmt.e, env)?;
        let mut vals = vec![];
        for a in rest {
            vals.push(if self.is_text(&a.e) { Val::Text(self.text(&a.e, env)?) } else { Val::Num(self.eval(&a.e, env)?) });
        }
        Ok(format_msg(&fmt, &vals))
    }

    // ---------- dispatch ----------

    pub(super) fn call(&mut self, name: &str, args: &[Arg], id: usize, env: &mut Env) -> Result<f64, String> {
        let i = env.i;
        let (ns, _) = name.split_once('.').unwrap_or((name, ""));
        match ns {
            "ta" => return self.ta_call(name, args, id, env),
            "array" => return self.array_call(name, args, id, env),
            "line" | "label" | "box" => return self.draw_call(name, args, env),
            "table" => return self.table_call(name, args, env),
            "strategy" if name.starts_with("strategy.closedtrades.") || name.starts_with("strategy.opentrades.") => {
                return self.trade_info(name, args, env)
            }
            "strategy" if name != "strategy" => return self.strategy_call(name, args, env).map(|_| NA),
            _ => {}
        }
        match name {
            // declaration settings are read at compile time; string inputs were folded at compile time
            "strategy" | "indicator" | "bgcolor" | "fill" | "alertcondition" | "barcolor" | "alert" | "input.string" | "input.symbol"
            | "input.timeframe" | "input.session" | "input.text_area" => Ok(NA),
            "input" | "input.int" | "input.float" | "input.bool" | "input.price" if self.overrides.contains_key(&id) => Ok(self.overrides[&id]),
            "input" | "input.int" | "input.float" | "input.bool" | "input.source" | "input.color" | "input.price" => self.req(args, 0, "defval", env),
            "color.new" => {
                let c = self.req(args, 0, "color", env)?;
                let t = self.opt(args, 1, "transp", env)?.unwrap_or(0.0);
                if c.is_nan() {
                    return Ok(NA);
                }
                let [r, g, b, _] = channels(c);
                Ok(rgba(r, g, b, (255.0 * (1.0 - t / 100.0)).round().clamp(0.0, 255.0) as u32))
            }
            "color.rgb" => {
                let (r, g, b) = (self.req(args, 0, "red", env)?, self.req(args, 1, "green", env)?, self.req(args, 2, "blue", env)?);
                let t = self.opt(args, 3, "transp", env)?.unwrap_or(0.0);
                Ok(rgba(r as u32, g as u32, b as u32, (255.0 * (1.0 - t / 100.0)).round().clamp(0.0, 255.0) as u32))
            }
            "color.r" | "color.g" | "color.b" | "color.t" => {
                let c = self.req(args, 0, "color", env)?;
                if c.is_nan() {
                    return Ok(NA);
                }
                let ch = channels(c);
                Ok(match name {
                    "color.r" => ch[0] as f64,
                    "color.g" => ch[1] as f64,
                    "color.b" => ch[2] as f64,
                    _ => (100.0 * (1.0 - ch[3] as f64 / 255.0)).round(),
                })
            }
            "str.format" | "str.tostring" => Err(format!("{name} returns a string, which can only be used in labels, logs and order ids")),
            "log.info" | "log.warning" | "log.error" => {
                let msg = match arg(args, 0, "message") {
                    _ if args.len() > 1 => self.format(args, env)?,
                    Some(m) => self.text(m, env)?,
                    None => return Err("log needs a message".into()),
                };
                let level = match name {
                    "log.info" => "info",
                    "log.warning" => "warning",
                    _ => "error",
                };
                self.logs.push_back(Log { time: env.bars[i].time, level, msg });
                if self.logs.len() > MAX_LOGS {
                    self.logs.pop_front();
                }
                Ok(NA)
            }
            "runtime.error" => {
                let msg = self.text_arg(args, 0, "message", env)?.unwrap_or_default();
                Err(msg)
            }
            "plot" | "hline" => self.plot(name, args, id, env),
            "plotshape" | "plotchar" => self.plotshape(name, args, env),
            "int" => Ok(self.req(args, 0, "x", env)?.trunc()),
            "float" => self.req(args, 0, "x", env),
            "bool" => Ok(b2f(truthy(self.req(args, 0, "x", env)?))),
            "nz" => {
                let v = self.req(args, 0, "source", env)?;
                Ok(if v.is_nan() { self.opt(args, 1, "replacement", env)?.unwrap_or(0.0) } else { v })
            }
            "na" => Ok(b2f(self.req(args, 0, "x", env)?.is_nan())),
            "fixnan" => {
                let v = self.req(args, 0, "source", env)?;
                let Ta::Fix(last) = self.ta.entry((self.frame, id)).or_insert(Ta::Fix(NA)) else { unreachable!() };
                if !v.is_nan() {
                    *last = v;
                }
                Ok(*last)
            }
            "math.max" | "math.min" | "math.avg" => {
                let mut vals = vec![];
                for a in args {
                    vals.push(self.eval(&a.e, env)?);
                }
                if vals.is_empty() || vals.iter().any(|v| v.is_nan()) {
                    return Ok(NA);
                }
                Ok(match name {
                    "math.max" => vals.iter().copied().fold(f64::NEG_INFINITY, f64::max),
                    "math.min" => vals.iter().copied().fold(f64::INFINITY, f64::min),
                    _ => vals.iter().sum::<f64>() / vals.len() as f64,
                })
            }
            "math.round" => {
                let v = self.req(args, 0, "number", env)?;
                let p = 10f64.powf(self.opt(args, 1, "precision", env)?.unwrap_or(0.0));
                Ok((v * p).round() / p)
            }
            "math.pow" => {
                let (b, e) = (self.req(args, 0, "base", env)?, self.req(args, 1, "exponent", env)?);
                Ok(b.powf(e))
            }
            "math.abs" | "math.sqrt" | "math.log" | "math.log10" | "math.exp" | "math.floor" | "math.ceil" | "math.sign" => {
                let v = self.req(args, 0, "number", env)?;
                Ok(match name {
                    "math.abs" => v.abs(),
                    "math.sqrt" => v.sqrt(),
                    "math.log" => v.ln(),
                    "math.log10" => v.log10(),
                    "math.exp" => v.exp(),
                    "math.floor" => v.floor(),
                    "math.ceil" => v.ceil(),
                    _ if v == 0.0 => 0.0,
                    _ => v.signum(),
                })
            }
            "year" | "month" | "dayofmonth" | "dayofweek" | "hour" | "minute" | "second" | "weekofyear" => {
                let ms = match arg(args, 0, "time") {
                    Some(e) => Some(self.eval(e, env)?),
                    None => None,
                };
                let tz = self.text_arg(args, 1, "timezone", env)?;
                let t = match (ms, tz) {
                    (Some(ms), _) if ms.is_nan() => return Ok(NA),
                    // a bar's own time in the exchange timezone is its wall clock
                    (None, None) => env.bars[i].time,
                    (ms, tz) => {
                        let utc = ms.map_or(env.bars[i].utc(), |ms| (ms / 1000.0).floor() as i64);
                        match tz.as_deref().or(self.chart_tz.as_deref()) {
                            Some(z) => utc + tz_offset(utc, z)?,
                            None => utc,
                        }
                    }
                };
                let (y, m, d) = civil(t);
                let days = t.div_euclid(86_400);
                Ok(match name {
                    "year" => y as f64,
                    "month" => m as f64,
                    "dayofmonth" => d as f64,
                    "dayofweek" => ((days + 4).rem_euclid(7) + 1) as f64, // Sunday = 1
                    "hour" => t.rem_euclid(86_400).div_euclid(3600) as f64,
                    "minute" => t.rem_euclid(3600).div_euclid(60) as f64,
                    "second" => t.rem_euclid(60) as f64,
                    _ => {
                        // weeks starting Sunday, week 1 contains Jan 1
                        let jan1 = civil_days(y, 1, 1);
                        ((days - jan1 + (jan1 + 4).rem_euclid(7)) / 7 + 1) as f64
                    }
                })
            }
            "barstate.isfirst" => Ok(b2f(i == 0)),
            "barstate.islast" => Ok(b2f(i + 1 == env.bars.len())),
            "barstate.isconfirmed" | "barstate.ishistory" | "barstate.isnew" => Ok(1.0),
            "barstate.isrealtime" => Ok(0.0),
            "last_bar_index" => Ok((env.bars.len() - 1) as f64),
            "ta.macd" | "ta.bb" => Err(format!("{name} returns a tuple: use [a, b, c] = {name}(...)")),
            _ => Err(format!("{name} is not available here")),
        }
    }

    fn plot(&mut self, name: &str, args: &[Arg], id: usize, env: &mut Env) -> Result<f64, String> {
        let i = env.i;
        let hline = name == "hline";
        let v = if hline { self.req(args, 0, "price", env)? } else { self.req(args, 0, "series", env)? };
        let color = match arg(args, 2, "color") {
            Some(e) => Some(self.eval(e, env)?),
            None => None,
        };
        let k = match self.plot_of.get(&id) {
            Some(&k) => k,
            None => {
                let title = self.text_arg(args, 1, "title", env)?.unwrap_or_else(|| format!("Plot {}", self.plots.len() + 1));
                let style = if hline { 0 } else { arg(args, 4, "style").and_then(literal).unwrap_or(0.0) as i32 };
                let width = if hline { 1.0 } else { self.opt(args, 3, "linewidth", env)?.unwrap_or(1.0) };
                self.plots.push(Plot { title, values: vec![NA; i + 1], colors: vec![], style, width });
                self.plot_of.insert(id, self.plots.len() - 1);
                self.plots.len() - 1
            }
        };
        let p = &mut self.plots[k];
        p.values[i] = v;
        if let Some(c) = color {
            if p.colors.len() < p.values.len() {
                p.colors.resize(p.values.len(), f64::INFINITY); // infinity = default color
            }
            p.colors[i] = c;
        }
        Ok(v)
    }

    fn plotshape(&mut self, name: &str, args: &[Arg], env: &mut Env) -> Result<f64, String> {
        let v = self.req(args, 0, "series", env)?;
        let loc = self.opt(args, 3, "location", env)?.unwrap_or(1.0) as usize;
        let fire = if loc == 5 { !v.is_nan() } else { truthy(v) };
        if !fire || self.markers.len() >= MAX_MARKERS {
            return Ok(NA);
        }
        let color = self.raw(args, 4, "color", hex(BLUE), env)?;
        let (shape, text) = if name == "plotshape" {
            let shape = match self.opt(args, 2, "style", env)?.unwrap_or(1.0) as usize {
                3 | 7 | 9 => "arrowUp",
                4 | 8 | 10 => "arrowDown",
                6 => "circle",
                _ => "square",
            };
            (shape, self.text_arg(args, 6, "text", env)?.unwrap_or_default())
        } else {
            ("circle", self.text_arg(args, 2, "char", env)?.unwrap_or_else(|| "★".into()))
        };
        let position = match loc {
            2 | 4 => "belowBar",
            5 => "atPriceMiddle",
            _ => "aboveBar",
        };
        self.markers.push(Marker { time: env.bars[env.i].time, position, shape, color: css(color), text, price: (loc == 5).then_some(v) });
        Ok(NA)
    }

    // ---------- strategy.* ----------

    /// strategy.closedtrades.* / strategy.opentrades.* (trade_num counts from 0).
    fn trade_info(&mut self, name: &str, args: &[Arg], env: &mut Env) -> Result<f64, String> {
        let k = self.req(args, 0, "trade_num", env)?;
        if !(k >= 0.0) {
            return Ok(NA);
        }
        let k = k as usize;
        let (c, bars) = (env.ctx, env.bars);
        let utc_ms = |bar: usize| bars.get(bar).map_or(NA, |b| b.utc() as f64 * 1000.0);
        let field = name.rsplit('.').next().unwrap_or("");
        let v = if name.starts_with("strategy.closedtrades.") {
            let Some(t) = c.closed.get(k) else { return Ok(NA) };
            let dir = if t.direction == "Long" { 1.0 } else { -1.0 };
            match field {
                "profit" => t.pnl,
                "profit_percent" => t.pnl_pct,
                "entry_price" => t.entry_price,
                "exit_price" => t.exit_price,
                "entry_time" => utc_ms(t.entry_bar),
                "exit_time" => utc_ms(t.exit_bar),
                "entry_bar_index" => t.entry_bar as f64,
                "exit_bar_index" => t.exit_bar as f64,
                "size" => dir * t.qty,
                "commission" => t.commission,
                _ => return Err(format!("{name} returns a string; use it in labels, logs or str.format")),
            }
        } else {
            let Some(t) = c.open.get(k) else { return Ok(NA) };
            match field {
                "profit" => t.profit,
                "profit_percent" => t.profit / (t.price * t.qty * c.pointvalue) * 100.0,
                "entry_price" => t.price,
                "entry_time" => utc_ms(t.bar),
                "entry_bar_index" => t.bar as f64,
                "size" => t.dir * t.qty,
                "commission" => t.commission,
                _ => return Err(format!("{name} returns a string; use it in labels, logs or str.format")),
            }
        };
        Ok(v)
    }

    fn strategy_call(&mut self, name: &str, args: &[Arg], env: &mut Env) -> Result<(), String> {
        if !self.when(args, env)? {
            return Ok(());
        }
        if arg(args, 99, "oca_name").is_some() {
            self.warn_once("oca_name / oca_type groups are not supported and are ignored");
        }
        let order = match name {
            "strategy.entry" | "strategy.order" => {
                let id = self.text_arg(args, 0, "id", env)?.unwrap_or_default();
                let dir = if self.req(args, 1, "direction", env)? > 0.0 { 1.0 } else { -1.0 };
                let qty = self.opt(args, 2, "qty", env)?;
                let price = Price { limit: self.opt(args, 3, "limit", env)?, stop: self.opt(args, 4, "stop", env)? };
                if name == "strategy.entry" { Order::Entry { id, dir, qty, price } } else { Order::Raw { id, dir, qty, price } }
            }
            "strategy.exit" => {
                let from = self.text_arg(args, 1, "from_entry", env)?.filter(|s| !s.is_empty());
                Order::Exit(ExitSpec {
                    id: self.text_arg(args, 0, "id", env)?.unwrap_or_default(),
                    from,
                    qty: self.opt(args, 2, "qty", env)?,
                    qty_pct: self.opt(args, 3, "qty_percent", env)?,
                    profit_ticks: self.opt(args, 4, "profit", env)?,
                    limit: self.opt(args, 5, "limit", env)?,
                    loss_ticks: self.opt(args, 6, "loss", env)?,
                    stop: self.opt(args, 7, "stop", env)?,
                    trail_price: self.opt(args, 8, "trail_price", env)?,
                    trail_points: self.opt(args, 9, "trail_points", env)?,
                    trail_offset: self.opt(args, 10, "trail_offset", env)?,
                })
            }
            "strategy.close" | "strategy.close_all" => {
                let all = name == "strategy.close_all";
                let id = if all { None } else { self.text_arg(args, 0, "id", env)? };
                let immediately = self.opt(args, 99, "immediately", env)?.is_some_and(truthy);
                let (qty, qty_pct) = if all { (None, None) } else { (self.opt(args, 99, "qty", env)?, self.opt(args, 99, "qty_percent", env)?) };
                Order::Close { id, qty, qty_pct, immediately }
            }
            "strategy.cancel" => Order::Cancel(Some(self.text_arg(args, 0, "id", env)?.unwrap_or_default())),
            "strategy.cancel_all" => Order::Cancel(None),
            _ => return Err(format!("{name} is not supported")),
        };
        env.orders.push(order);
        Ok(())
    }

    // ---------- ta.* ----------

    fn ta_call(&mut self, name: &str, args: &[Arg], id: usize, env: &mut Env) -> Result<f64, String> {
        let b = env.bars[env.i];
        let key = (self.frame, id);
        match name {
            "ta.crossover" | "ta.crossunder" | "ta.cross" => {
                let (x, y) = (self.req(args, 0, "source1", env)?, self.req(args, 1, "source2", env)?);
                let Ta::Cross(c) = self.ta.entry(key).or_insert_with(|| Ta::Cross(Cross::new())) else { unreachable!() };
                let (over, under) = c.next(x, y);
                Ok(b2f(match name {
                    "ta.crossover" => over,
                    "ta.crossunder" => under,
                    _ => over || under,
                }))
            }
            "ta.atr" => {
                let n = length(name, self.req(args, 0, "length", env)?)?;
                let Ta::Atr(t) = self.ta.entry(key).or_insert_with(|| Ta::Atr(Atr::new(n))) else { unreachable!() };
                Ok(t.next(b.high, b.low, b.close))
            }
            "ta.tr" => {
                let handle_na = self.opt(args, 0, "handle_na", env)?.is_some_and(truthy);
                let Ta::Tr(t) = self.ta.entry(key).or_insert_with(|| Ta::Tr(Tr::new())) else { unreachable!() };
                Ok(t.next(b.high, b.low, b.close, handle_na))
            }
            "ta.change" => {
                let x = self.req(args, 0, "source", env)?;
                let n = length(name, self.opt(args, 1, "length", env)?.unwrap_or(1.0))?;
                let Ta::Change(t) = self.ta.entry(key).or_insert_with(|| Ta::Change(Change::new(n))) else { unreachable!() };
                Ok(t.next(x))
            }
            "ta.highest" | "ta.lowest" => {
                let max = name == "ta.highest";
                // ta.highest(length) uses high; ta.highest(source, length)
                let (x, n) = if args.len() == 1 && args[0].name.as_deref() != Some("source") {
                    (if max { b.high } else { b.low }, self.req(args, 0, "length", env)?)
                } else {
                    (self.req(args, 0, "source", env)?, self.req(args, 1, "length", env)?)
                };
                let n = length(name, n)?;
                let Ta::Ext(t) = self.ta.entry(key).or_insert_with(|| Ta::Ext(Extreme::new(n, max))) else { unreachable!() };
                Ok(t.next(x))
            }
            "ta.macd" | "ta.bb" => Err(format!("{name} returns a tuple: use [a, b, c] = {name}(...)")),
            _ => {
                // single-source, single-length functions
                let x = self.req(args, 0, "source", env)?;
                let n = length(name, self.req(args, 1, "length", env)?)?;
                let st = self.ta.entry(key).or_insert_with(|| match name {
                    "ta.sma" => Ta::Sma(Sma::new(n)),
                    "ta.ema" => Ta::Ema(Ema::new(n)),
                    "ta.rma" => Ta::Ema(Ema::rma(n)),
                    "ta.wma" => Ta::Wma(Wma::new(n)),
                    "ta.stdev" => Ta::Stdev(Stdev::new(n)),
                    _ => Ta::Rsi(Rsi::new(n)),
                });
                Ok(match st {
                    Ta::Sma(t) => t.next(x),
                    Ta::Ema(t) => t.next(x),
                    Ta::Wma(t) => t.next(x),
                    Ta::Stdev(t) => t.next(x),
                    Ta::Rsi(t) => t.next(x),
                    _ => unreachable!(),
                })
            }
        }
    }

    pub(super) fn tuple_call(&mut self, name: &str, args: &[Arg], id: usize, env: &mut Env) -> Result<Vec<f64>, String> {
        let key = (self.frame, id);
        match name {
            "ta.macd" => {
                let x = self.req(args, 0, "source", env)?;
                let f = length(name, self.req(args, 1, "fastlen", env)?)?;
                let s = length(name, self.req(args, 2, "slowlen", env)?)?;
                let g = length(name, self.req(args, 3, "siglen", env)?)?;
                let Ta::Macd(t) = self.ta.entry(key).or_insert_with(|| Ta::Macd(Macd::new(f, s, g))) else { unreachable!() };
                let (m, sg, h) = t.next(x);
                Ok(vec![m, sg, h])
            }
            "ta.bb" => {
                let x = self.req(args, 0, "series", env)?;
                let n = length(name, self.req(args, 1, "length", env)?)?;
                let mult = self.req(args, 2, "mult", env)?;
                let Ta::Bb(sma, sd) = self.ta.entry(key).or_insert_with(|| Ta::Bb(Sma::new(n), Stdev::new(n))) else { unreachable!() };
                let (basis, dev) = (sma.next(x), mult * sd.next(x));
                Ok(vec![basis, basis + dev, basis - dev])
            }
            _ => Err(format!("{name} does not return a tuple")),
        }
    }

    // ---------- arrays ----------

    /// Array handle -> index. Handles are plain numbers; each creating call site reuses its array.
    fn array(&self, h: f64, f: &str) -> Result<usize, String> {
        if h.is_nan() || h < 0.0 || h as usize >= self.arrays.len() {
            return Err(format!("{f}: the array is na"));
        }
        Ok(h as usize)
    }
    fn new_array(&mut self, id: usize, contents: Vec<f64>) -> f64 {
        let key = (self.frame, id);
        let h = match self.array_of.get(&key) {
            Some(&h) => {
                self.arrays[h] = contents;
                h
            }
            None => {
                self.arrays.push(contents);
                self.array_of.insert(key, self.arrays.len() - 1);
                self.arrays.len() - 1
            }
        };
        h as f64
    }

    fn array_call(&mut self, name: &str, args: &[Arg], id: usize, env: &mut Env) -> Result<f64, String> {
        if name.starts_with("array.new_") {
            let n = self.opt(args, 0, "size", env)?.unwrap_or(0.0);
            let init = self.raw(args, 1, "initial_value", NA, env)?;
            if !(n >= 0.0) {
                return Err(format!("{name}: size must be >= 0"));
            }
            return Ok(self.new_array(id, vec![init; n as usize]));
        }
        if name == "array.from" {
            let vals = args.iter().map(|a| self.eval(&a.e, env)).collect::<Result<Vec<_>, _>>()?;
            return Ok(self.new_array(id, vals));
        }
        let a = {
            let h = self.req(args, 0, "id", env)?;
            self.array(h, name)?
        };
        let len = self.arrays[a].len();
        // index argument: negative counts from the end
        let index = |me: &mut Self, env: &mut Env, pos: usize, allow_end: bool| -> Result<usize, String> {
            let k = me.req(args, pos, "index", env)?;
            let k = if k < 0.0 { k + len as f64 } else { k };
            let max = if allow_end { len } else { len.saturating_sub(1) };
            if !(k >= 0.0) || k as usize > max || (!allow_end && len == 0) {
                return Err(format!("{name}: index {k} is out of bounds, array size is {len}"));
            }
            Ok(k as usize)
        };
        let nonempty = |len: usize| if len == 0 { Err(format!("{name}: the array is empty")) } else { Ok(()) };
        let stats = |v: &[f64]| -> (f64, f64) {
            let n = v.len() as f64;
            let mean = v.iter().sum::<f64>() / n;
            (mean, v.iter().map(|x| (x - mean) * (x - mean)).sum::<f64>() / n)
        };
        Ok(match name {
            "array.size" => len as f64,
            "array.get" => {
                let k = index(self, env, 1, false)?;
                self.arrays[a][k]
            }
            "array.set" => {
                let k = index(self, env, 1, false)?;
                let v = self.req(args, 2, "value", env)?;
                self.arrays[a][k] = v;
                NA
            }
            "array.push" | "array.unshift" => {
                let v = self.req(args, 1, "value", env)?;
                if name == "array.push" { self.arrays[a].push(v) } else { self.arrays[a].insert(0, v) }
                NA
            }
            "array.insert" => {
                let k = index(self, env, 1, true)?;
                let v = self.req(args, 2, "value", env)?;
                self.arrays[a].insert(k, v);
                NA
            }
            "array.pop" => {
                nonempty(len)?;
                self.arrays[a].pop().unwrap()
            }
            "array.shift" => {
                nonempty(len)?;
                self.arrays[a].remove(0)
            }
            "array.remove" => {
                let k = index(self, env, 1, false)?;
                self.arrays[a].remove(k)
            }
            "array.clear" => {
                self.arrays[a].clear();
                NA
            }
            "array.first" | "array.last" => {
                nonempty(len)?;
                if name == "array.first" { self.arrays[a][0] } else { self.arrays[a][len - 1] }
            }
            "array.sum" => self.arrays[a].iter().sum(),
            "array.avg" | "array.stdev" | "array.variance" => {
                if len == 0 {
                    return Ok(NA);
                }
                let (mean, var) = stats(&self.arrays[a]);
                match name {
                    "array.avg" => mean,
                    "array.variance" => var,
                    _ => var.sqrt(),
                }
            }
            "array.min" | "array.max" | "array.range" => {
                if len == 0 {
                    return Ok(NA);
                }
                let v = &self.arrays[a];
                let (lo, hi) = (v.iter().copied().fold(f64::INFINITY, f64::min), v.iter().copied().fold(f64::NEG_INFINITY, f64::max));
                match name {
                    "array.min" => lo,
                    "array.max" => hi,
                    _ => hi - lo,
                }
            }
            "array.median" => {
                if len == 0 {
                    return Ok(NA);
                }
                let mut v = self.arrays[a].clone();
                v.sort_by(f64::total_cmp);
                if len % 2 == 1 { v[len / 2] } else { (v[len / 2 - 1] + v[len / 2]) / 2.0 }
            }
            "array.includes" | "array.indexof" | "array.lastindexof" => {
                let x = self.req(args, 1, "value", env)?;
                let v = &self.arrays[a];
                let pos = if name == "array.lastindexof" { v.iter().rposition(|y| *y == x) } else { v.iter().position(|y| *y == x) };
                match name {
                    "array.includes" => b2f(pos.is_some()),
                    _ => pos.map_or(-1.0, |p| p as f64),
                }
            }
            "array.sort" => {
                let desc = self.opt(args, 1, "order", env)?.is_some_and(|o| o == 1.0);
                self.arrays[a].sort_by(|x, y| if desc { y.total_cmp(x) } else { x.total_cmp(y) });
                NA
            }
            "array.reverse" => {
                self.arrays[a].reverse();
                NA
            }
            "array.fill" => {
                let v = self.req(args, 1, "value", env)?;
                let from = (self.opt(args, 2, "index_from", env)?.unwrap_or(0.0).max(0.0) as usize).min(len);
                let to = (self.opt(args, 3, "index_to", env)?.unwrap_or(len as f64).max(0.0) as usize).min(len);
                for x in &mut self.arrays[a][from..to.max(from)] {
                    *x = v;
                }
                NA
            }
            "array.concat" => {
                let h2 = self.req(args, 1, "id2", env)?;
                let b = self.array(h2, name)?;
                let other = self.arrays[b].clone();
                self.arrays[a].extend(other);
                a as f64
            }
            "array.copy" => {
                let v = self.arrays[a].clone();
                self.new_array(id, v)
            }
            "array.slice" => {
                let from = (self.req(args, 1, "index_from", env)?.max(0.0) as usize).min(len);
                let to = (self.req(args, 2, "index_to", env)?.max(0.0) as usize).min(len);
                let v = self.arrays[a][from..to.max(from)].to_vec();
                self.new_array(id, v)
            }
            "array.join" => return Err("array.join returns a string, which can only be used in labels and logs".into()),
            _ => return Err(format!("{name} is not supported")),
        })
    }

    /// Iteration for `for x in arr`: current length and value at k (the array may change inside the loop).
    pub(super) fn array_item(&self, h: f64, k: usize) -> Result<Option<f64>, String> {
        let a = self.array(h, "for ... in")?;
        Ok(self.arrays[a].get(k).copied())
    }

    // ---------- drawings ----------

    fn draw_call(&mut self, name: &str, args: &[Arg], env: &mut Env) -> Result<f64, String> {
        let (max_lines, max_labels, max_boxes) = (self.decl.max_lines, self.decl.max_labels, self.decl.max_boxes);
        let xtime_of = |me: &mut Self, env: &mut Env, pos: usize| -> Result<bool, String> { Ok(me.opt(args, pos, "xloc", env)? == Some(1.0)) };
        match name {
            "line.new" => {
                let l = LineObj {
                    x1: self.req(args, 0, "x1", env)?,
                    y1: self.req(args, 1, "y1", env)?,
                    x2: self.req(args, 2, "x2", env)?,
                    y2: self.req(args, 3, "y2", env)?,
                    xtime: xtime_of(self, env, 4)?,
                    extend: self.opt(args, 5, "extend", env)?.unwrap_or(0.0) as usize,
                    color: self.raw(args, 6, "color", hex(BLUE), env)?,
                    style: self.opt(args, 7, "style", env)?.unwrap_or(0.0) as usize,
                    width: self.opt(args, 8, "width", env)?.unwrap_or(1.0),
                };
                return Ok(self.lines.add(l, max_lines));
            }
            "label.new" => {
                let l = LabelObj {
                    x: self.req(args, 0, "x", env)?,
                    y: self.req(args, 1, "y", env)?,
                    text: self.text_arg(args, 2, "text", env)?.unwrap_or_default(),
                    xtime: xtime_of(self, env, 3)?,
                    yloc: self.opt(args, 4, "yloc", env)?.unwrap_or(0.0) as usize,
                    color: self.raw(args, 5, "color", hex(BLUE), env)?,
                    style: self.opt(args, 6, "style", env)?.unwrap_or(0.0) as usize,
                    textcolor: self.raw(args, 7, "textcolor", hex(0xFFFFFF), env)?,
                    size: self.opt(args, 8, "size", env)?.unwrap_or(3.0) as usize,
                };
                return Ok(self.labels.add(l, max_labels));
            }
            "box.new" => {
                let b = BoxObj {
                    left: self.req(args, 0, "left", env)?,
                    top: self.req(args, 1, "top", env)?,
                    right: self.req(args, 2, "right", env)?,
                    bottom: self.req(args, 3, "bottom", env)?,
                    border: self.raw(args, 4, "border_color", hex(BLUE), env)?,
                    width: self.opt(args, 5, "border_width", env)?.unwrap_or(1.0),
                    extend: self.opt(args, 7, "extend", env)?.unwrap_or(0.0) as usize,
                    xtime: xtime_of(self, env, 8)?,
                    bg: self.raw(args, 9, "bgcolor", rgba(0x21, 0x96, 0xF3, 51), env)?,
                    text: self.text_arg(args, 10, "text", env)?.unwrap_or_default(),
                    textcolor: self.raw(args, 12, "text_color", hex(0xFFFFFF), env)?,
                };
                return Ok(self.boxes.add(b, max_boxes));
            }
            _ => {}
        }
        let h = self.req(args, 0, "id", env)?;
        // setters/getters take (id, value[, value]) in order
        let val = |me: &mut Self, env: &mut Env, pos: usize| -> Result<f64, String> {
            match args.get(pos) {
                Some(a) => me.eval(&a.e, env),
                None => Err(format!("{name}: missing argument")),
            }
        };
        match name {
            "line.delete" => self.lines.delete(h),
            "label.delete" => self.labels.delete(h),
            "box.delete" => self.boxes.delete(h),
            "line.copy" => return Ok(match self.lines.get(h).cloned() {
                Some(l) => self.lines.add(l, max_lines),
                None => NA,
            }),
            "label.copy" => return Ok(match self.labels.get(h).cloned() {
                Some(l) => self.labels.add(l, max_labels),
                None => NA,
            }),
            "box.copy" => return Ok(match self.boxes.get(h).cloned() {
                Some(b) => self.boxes.add(b, max_boxes),
                None => NA,
            }),
            "label.set_text" => {
                let t = match args.get(1) {
                    Some(a) => self.text(&a.e, env)?,
                    None => String::new(),
                };
                if let Some(l) = self.labels.get(h) {
                    l.text = t;
                }
            }
            "box.set_text" => {
                let t = match args.get(1) {
                    Some(a) => self.text(&a.e, env)?,
                    None => String::new(),
                };
                if let Some(b) = self.boxes.get(h) {
                    b.text = t;
                }
            }
            n if n.starts_with("line.get_") => {
                let Some(l) = self.lines.get(h).cloned() else { return Ok(NA) };
                return Ok(match n {
                    "line.get_x1" => l.x1,
                    "line.get_y1" => l.y1,
                    "line.get_x2" => l.x2,
                    "line.get_y2" => l.y2,
                    _ => {
                        let x = val(self, env, 1)?;
                        if l.x2 == l.x1 { l.y1 } else { l.y1 + (l.y2 - l.y1) * (x - l.x1) / (l.x2 - l.x1) }
                    }
                });
            }
            n if n.starts_with("label.get_") => {
                let Some(l) = self.labels.get(h).cloned() else { return Ok(NA) };
                return Ok(if n == "label.get_x" { l.x } else { l.y });
            }
            n if n.starts_with("box.get_") => {
                let Some(b) = self.boxes.get(h).cloned() else { return Ok(NA) };
                return Ok(match n {
                    "box.get_left" => b.left,
                    "box.get_top" => b.top,
                    "box.get_right" => b.right,
                    _ => b.bottom,
                });
            }
            n if n.starts_with("line.set_") => {
                let a = val(self, env, 1)?;
                let b = if matches!(n, "line.set_xy1" | "line.set_xy2") { val(self, env, 2)? } else { NA };
                if let Some(l) = self.lines.get(h) {
                    match n {
                        "line.set_x1" => l.x1 = a,
                        "line.set_y1" => l.y1 = a,
                        "line.set_x2" => l.x2 = a,
                        "line.set_y2" => l.y2 = a,
                        "line.set_xy1" => (l.x1, l.y1) = (a, b),
                        "line.set_xy2" => (l.x2, l.y2) = (a, b),
                        "line.set_color" => l.color = a,
                        "line.set_width" => l.width = a,
                        "line.set_style" => l.style = a as usize,
                        _ => l.extend = a as usize,
                    }
                }
            }
            n if n.starts_with("label.set_") => {
                let a = val(self, env, 1)?;
                let b = if n == "label.set_xy" { val(self, env, 2)? } else { NA };
                if let Some(l) = self.labels.get(h) {
                    match n {
                        "label.set_x" => l.x = a,
                        "label.set_y" => l.y = a,
                        "label.set_xy" => (l.x, l.y) = (a, b),
                        "label.set_color" => l.color = a,
                        "label.set_textcolor" => l.textcolor = a,
                        "label.set_style" => l.style = a as usize,
                        "label.set_yloc" => l.yloc = a as usize,
                        _ => l.size = a as usize,
                    }
                }
            }
            n if n.starts_with("box.set_") => {
                let a = val(self, env, 1)?;
                let b = if matches!(n, "box.set_lefttop" | "box.set_rightbottom") { val(self, env, 2)? } else { NA };
                if let Some(x) = self.boxes.get(h) {
                    match n {
                        "box.set_left" => x.left = a,
                        "box.set_top" => x.top = a,
                        "box.set_right" => x.right = a,
                        "box.set_bottom" => x.bottom = a,
                        "box.set_lefttop" => (x.left, x.top) = (a, b),
                        "box.set_rightbottom" => (x.right, x.bottom) = (a, b),
                        "box.set_bgcolor" => x.bg = a,
                        "box.set_border_color" => x.border = a,
                        "box.set_border_width" => x.width = a,
                        "box.set_text_color" => x.textcolor = a,
                        _ => x.extend = a as usize,
                    }
                }
            }
            _ => return Err(format!("{name} is not supported")),
        }
        Ok(NA)
    }
}

impl Pine {
    /// Pine tables: drawn once, on top of the chart (TradingView only shows their last state).
    fn table_call(&mut self, name: &str, args: &[Arg], env: &mut Env) -> Result<f64, String> {
        if name == "table.new" {
            let position = self.req(args, 0, "position", env)?;
            let cols = self.req(args, 1, "columns", env)?;
            let rows = self.req(args, 2, "rows", env)?;
            if !(cols >= 1.0 && rows >= 1.0 && cols * rows <= 10_000.0) {
                return Err(format!("table.new: bad size {cols} x {rows}"));
            }
            let (cols, rows) = (cols as usize, rows as usize);
            let t = TableObj {
                position: if position.is_nan() { 2 } else { position as usize },
                cols,
                rows,
                bg: self.raw(args, 3, "bgcolor", NA, env)?,
                frame: self.raw(args, 4, "frame_color", NA, env)?,
                frame_width: self.opt(args, 5, "frame_width", env)?.unwrap_or(0.0),
                border: self.raw(args, 6, "border_color", NA, env)?,
                border_width: self.opt(args, 7, "border_width", env)?.unwrap_or(0.0),
                cells: vec![None; cols * rows],
                merges: vec![],
            };
            return Ok(self.tables.add(t, usize::MAX));
        }
        let h = self.req(args, 0, "table_id", env)?;
        // cell address, checked like TradingView
        let cell_at = |me: &mut Self, env: &mut Env, cpos: usize| -> Result<Option<usize>, String> {
            let (c, r) = (me.req(args, cpos, "column", env)?, me.req(args, cpos + 1, "row", env)?);
            let Some(t) = me.tables.get(h) else { return Ok(None) };
            if !(c >= 0.0 && r >= 0.0) || c as usize >= t.cols || r as usize >= t.rows {
                return Err(format!("{name}: cell ({c}, {r}) is outside the {} x {} table", t.cols, t.rows));
            }
            Ok(Some(r as usize * t.cols + c as usize))
        };
        match name {
            "table.cell" => {
                let Some(k) = cell_at(self, env, 1)? else { return Ok(NA) };
                let cell = Cell {
                    text: self.text_arg(args, 3, "text", env)?.unwrap_or_default(),
                    color: self.raw(args, 6, "text_color", hex(0x000000), env)?,
                    halign: self.opt(args, 7, "text_halign", env)?.unwrap_or(1.0) as usize,
                    size: self.opt(args, 9, "text_size", env)?.unwrap_or(0.0) as usize,
                    bg: self.raw(args, 10, "bgcolor", NA, env)?,
                };
                if let Some(t) = self.tables.get(h) {
                    t.cells[k] = Some(cell);
                }
            }
            "table.cell_set_text" | "table.cell_set_bgcolor" | "table.cell_set_text_color" | "table.cell_set_text_size" | "table.cell_set_text_halign" => {
                let Some(k) = cell_at(self, env, 1)? else { return Ok(NA) };
                let text = if name == "table.cell_set_text" { self.text_arg(args, 3, "text", env)? } else { None };
                let v = if name == "table.cell_set_text" { NA } else { self.raw(args, 3, "value", NA, env)? };
                if let Some(t) = self.tables.get(h) {
                    let c = t.cells[k].get_or_insert(Cell { text: String::new(), bg: NA, color: hex(0x000000), size: 0, halign: 1 });
                    match name {
                        "table.cell_set_text" => c.text = text.unwrap_or_default(),
                        "table.cell_set_bgcolor" => c.bg = v,
                        "table.cell_set_text_color" => c.color = v,
                        "table.cell_set_text_size" => c.size = v as usize,
                        _ => c.halign = v as usize,
                    }
                }
            }
            "table.merge_cells" | "table.clear" => {
                let Some(start) = cell_at(self, env, 1)? else { return Ok(NA) };
                let end = if arg(args, 3, "end_column").is_some() { cell_at(self, env, 3)?.unwrap_or(start) } else { start };
                if let Some(t) = self.tables.get(h) {
                    let (c0, r0, c1, r1) = (start % t.cols, start / t.cols, end % t.cols, end / t.cols);
                    if name == "table.merge_cells" {
                        t.merges.push((c0.min(c1), r0.min(r1), c0.max(c1), r0.max(r1)));
                    } else {
                        for r in r0.min(r1)..=r0.max(r1) {
                            for c in c0.min(c1)..=c0.max(c1) {
                                t.cells[r * t.cols + c] = None;
                            }
                        }
                        t.merges.retain(|m| !(m.0 >= c0.min(c1) && m.2 <= c0.max(c1) && m.1 >= r0.min(r1) && m.3 <= r0.max(r1)));
                    }
                }
            }
            "table.delete" => self.tables.delete(h),
            _ => {
                let v = self.raw(args, 1, "value", NA, env)?;
                if let Some(t) = self.tables.get(h) {
                    match name {
                        "table.set_position" => t.position = v as usize,
                        "table.set_bgcolor" => t.bg = v,
                        "table.set_border_color" => t.border = v,
                        "table.set_border_width" => t.border_width = v,
                        "table.set_frame_color" => t.frame = v,
                        _ => t.frame_width = v,
                    }
                }
            }
        }
        Ok(NA)
    }
}

/// Days since the epoch of a civil date.
fn civil_days(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}
