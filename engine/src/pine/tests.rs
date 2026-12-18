use super::builtins::fmt_num;
use super::*;
use crate::engine::{run, QtyType, Report, Settings};

fn bars(n: usize) -> Vec<Bar> {
    (0..n)
        .map(|k| {
            let c = 100.0 + 10.0 * (k as f64 / 7.0).sin() + k as f64 * 0.05;
            Bar { time: k as i64 * 86_400, open: c - 0.3, high: c + 1.0, low: c - 1.2, close: c, volume: 1000.0, utc: None }
        })
        .collect()
}
fn settings() -> Settings {
    Settings {
        initial_capital: 10_000.0,
        qty_type: QtyType::PercentOfEquity,
        qty: 100.0,
        commission_pct: 0.05,
        slippage_ticks: 1.0,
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
fn chart() -> Chart {
    Chart { symbol: "TEST".into(), tf: "1D".into(), tz: None }
}
fn compile(code: &str) -> Pine {
    Pine::compile(code, chart()).unwrap()
}
fn run_on(code: &str, b: &[Bar]) -> (Pine, Report) {
    let mut p = compile(code);
    let mut s = settings();
    p.apply_decl(&mut s);
    let r = run(b, &s, &mut p).unwrap();
    (p, r)
}
fn plots(code: &str, n: usize) -> Vec<Vec<f64>> {
    run_on(code, &bars(n)).0.plots.into_iter().map(|p| p.values).collect()
}
fn same(a: f64, b: f64) -> bool {
    a.to_bits() == b.to_bits() || (a.is_nan() && b.is_nan())
}

#[test]
fn var_reassign_history_and_ternary() {
    let code = "//@version=5\nindicator('t')\nvar c = 0\nc := c + 1\nx = close > open ? 1 : 0\nplot(c)\nplot(c[2])\nplot(nz(c[5], -1))\nplot(x)";
    let p = plots(code, 4);
    assert_eq!(p[0], vec![1.0, 2.0, 3.0, 4.0]);
    assert!(p[1][1].is_nan() && p[1][3] == 2.0);
    assert_eq!(p[2][3], -1.0);
    assert_eq!(p[3][0], 1.0);
}

#[test]
fn ta_calls_match_the_primitives() {
    let b = bars(80);
    let p = plots("r = ta.rsi(close, 14)\nplot(r)\n[m, s, h] = ta.macd(close, 12, 26, 9)\nplot(h)\nplot(ta.sma(close, 5)[1])", 80);
    let (mut rsi, mut macd, mut sma) = (Rsi::new(14), Macd::new(12, 26, 9), Sma::new(5));
    let mut prev_sma = NA;
    for (k, bar) in b.iter().enumerate() {
        assert!(same(rsi.next(bar.close), p[0][k]));
        assert!(same(macd.next(bar.close).2, p[1][k]));
        assert!(same(prev_sma, p[2][k]));
        prev_sma = sma.next(bar.close);
    }
}

#[test]
fn loops_with_break_and_continue() {
    let code = "
highest3 = high
for i = 1 to 2
    if high[i] > highest3
        highest3 := high[i]
s = 0
for i = 10 to 1 by 3
    if i == 7
        continue
    s += i
    if i < 5
        break
n = 0
while n < 3
    n += 1
plot(highest3)
plot(s)
plot(n)";
    let p = plots(code, 10);
    let mut h = Extreme::new(3, true);
    for (k, b) in bars(10).iter().enumerate() {
        let v = h.next(b.high);
        if k >= 2 {
            assert_eq!(p[0][k], v);
        }
    }
    assert_eq!(p[1][9], 10.0 + 4.0); // 10, (7 skipped), 4 then break
    assert_eq!(p[2][9], 3.0);
}

#[test]
fn user_functions_tuples_and_per_call_site_state() {
    let code = "
f(x) => ta.sma(x, 3)
g(float a, b = 10) =>
    s = a + b
    [s, s * 2]
[u, v] = g(1)
[w, _] = g(1, b = 2)
plot(f(close))
plot(f(open))
plot(u)
plot(v)
plot(w)";
    let p = plots(code, 6);
    let (mut a, mut b) = (Sma::new(3), Sma::new(3));
    for (k, bar) in bars(6).iter().enumerate() {
        assert!(same(p[0][k], a.next(bar.close)), "f(close) keeps its own state");
        assert!(same(p[1][k], b.next(bar.open)), "f(open) keeps its own state");
    }
    assert_eq!((p[2][5], p[3][5], p[4][5]), (11.0, 22.0, 3.0));
}

#[test]
fn switch_and_if_expressions() {
    let code = "
mode = input.string('B', 'Mode')
k = switch mode
    'A' => 1
    'B' => 2
    => 3
d = switch
    close > open => 1
    => -1
e = if bar_index % 2 == 0
    10
else if bar_index == 1
    20
else
    30
var hits = 0
switch
    bar_index == 2 => hits += 1
    bar_index == 3 =>
        hits += 10
plot(k)
plot(d)
plot(e)
plot(hits)";
    let p = plots(code, 4);
    assert_eq!(p[0][3], 2.0);
    assert_eq!(p[1][0], 1.0); // close > open in the fixture
    assert_eq!((p[2][0], p[2][1], p[2][3]), (10.0, 20.0, 30.0));
    assert_eq!(p[3][3], 11.0);
}

#[test]
fn arrays_methods_and_for_in() {
    let code = "
var a = array.new_float()
a.push(close)
if a.size() > 3
    a.shift()
float[] b = array.from(3, 1, 2)
b.sort()
s = 0.0
for [i, x] in b
    s += x * i
m = array.max(a)
plot(a.size())
plot(s)
plot(m)
plot(array.get(b, -1))";
    let p = plots(code, 6);
    assert_eq!(p[0][5], 3.0); // keeps the last 3 closes
    assert_eq!(p[1][5], 0.0 * 1.0 + 1.0 * 2.0 + 2.0 * 3.0);
    assert_eq!(p[2][5], bars(6)[3..6].iter().map(|b| b.close).fold(f64::MIN, f64::max));
    assert_eq!(p[3][0], 3.0);
    let e = Pine::compile("a = array.new_float(2)\nx = array.get(a, 5)", chart()).unwrap();
    let mut e = e;
    let err = run(&bars(2), &settings(), &mut e).err().unwrap();
    assert!(err.contains("out of bounds"));
}

#[test]
fn request_security_higher_timeframe_semantics() {
    // 3 days x 4 hourly bars; daily close = day number
    let hourly: Vec<Bar> = (0..12)
        .map(|k| {
            let t = (k / 4) * 86_400 + (k % 4) * 3600;
            Bar { time: t, open: 1.0, high: 1.0, low: 1.0, close: 1.0, ..Default::default() }
        })
        .collect();
    let daily: Vec<Bar> = (0..3).map(|d| Bar { time: d * 86_400, close: d as f64 + 1.0, ..Default::default() }).collect();
    let code = "
d = request.security(syminfo.tickerid, 'D', close)
la = request.security(syminfo.tickerid, 'D', close, lookahead = barmerge.lookahead_on)
prev = request.security(syminfo.tickerid, 'D', close[1], lookahead = barmerge.lookahead_on)
[c, s] = request.security(syminfo.tickerid, 'D', [close, ta.sma(close, 2)])
plot(d)
plot(la)
plot(prev)
plot(s)";
    let mut p = Pine::compile(code, Chart { symbol: "TEST".into(), tf: "1h".into(), tz: None }).unwrap();
    assert_eq!(p.needs(), vec![("TEST".to_string(), "1D".to_string())]);
    p.provide("TEST".into(), "1D".into(), daily);
    run(&hourly, &settings(), &mut p).unwrap();
    let v = |k: usize| p.plots[k].values.clone();
    // lookahead_off: day 2's close shows on day 2's last hour; earlier hours show day 1
    assert!(v(0)[0].is_nan() && v(0)[3] == 1.0);
    assert_eq!(&v(0)[4..8], &[1.0, 1.0, 1.0, 2.0]);
    assert_eq!(&v(1)[4..8], &[2.0, 2.0, 2.0, 2.0]); // lookahead_on leaks the future
    assert_eq!(&v(2)[8..12], &[2.0, 2.0, 2.0, 2.0]); // the non-repainting idiom
    assert_eq!(v(3)[7], 1.5); // sma(close, 2) evaluated on daily bars
    let err = Pine::compile("x = request.security(syminfo.tickerid, '5', close)", Chart { symbol: "T".into(), tf: "1h".into(), tz: None }).err().unwrap();
    assert!(err.contains("lower"));
}

#[test]
fn drawings_markers_and_colors() {
    let code = "
indicator('d', overlay = true, max_lines_count = 2)
line.new(bar_index, high, bar_index + 1, low, color = color.new(color.red, 50), extend = extend.right)
var lb = label.new(bar_index, close, 'start')
label.set_text(lb, 'n=' + str.tostring(bar_index))
var bx = box.new(0, 200, 1, 100, bgcolor = #ff000080)
box.set_right(bx, bar_index)
plotshape(bar_index == 1, 'S', shape.triangleup, location.belowbar, color.green, text = 'go')
plot(close, 'C', color = close > open ? color.green : na)";
    let b = bars(5);
    let (p, _) = run_on(code, &b);
    let d = p.drawings(&b);
    assert_eq!(d.lines.len(), 2); // max_lines_count keeps the newest
    assert_eq!((d.lines[1].x1, d.lines[1].x2, d.lines[1].extend), (4.0, 5.0, "right"));
    assert_eq!(d.lines[0].color.as_deref(), Some("rgba(255,82,82,0.502)"));
    assert_eq!(d.labels[0].text, "n=4");
    assert_eq!((d.boxes[0].x2, d.boxes[0].bg.as_deref()), (4.0, Some("rgba(255,0,0,0.502)")));
    assert_eq!(p.markers.len(), 1);
    assert_eq!((p.markers[0].time, p.markers[0].shape, p.markers[0].position, p.markers[0].text.as_str()), (86_400, "arrowUp", "belowBar", "go"));
    let colors = &p.plots[0].colors;
    assert!(!colors.is_empty() && colors.iter().all(|c| c.is_nan() || css(*c).is_some()));
}

#[test]
fn strategy_orders_limit_partial_and_pyramiding() {
    let code = "
strategy('x', pyramiding = 2, default_qty_type = strategy.fixed, default_qty_value = 4)
if bar_index == 1
    strategy.entry('A', strategy.long, limit = low - 50)
if bar_index == 2
    strategy.entry('B', strategy.long)
    strategy.entry('C', strategy.long)
strategy.exit('TP', 'B', qty_percent = 50, profit = 100000)
if bar_index == 30
    strategy.cancel('A')
    strategy.close_all()
plot(strategy.opentrades)";
    let (p, r) = run_on(code, &bars(40));
    // A's limit is far below price -> never fills and is cancelled; B and C fill (pyramiding 2)
    assert!(r.trades.iter().all(|t| t.entry_signal != "A"));
    let signals: Vec<_> = r.trades.iter().map(|t| (t.entry_signal.as_str(), t.qty)).collect();
    assert_eq!(signals, vec![("B", 4.0), ("C", 4.0)]);
    assert_eq!(p.plots[0].values[5], 2.0);
}

#[test]
fn strings_logs_and_constants() {
    let code = "
grp = 'Sizing'
mode = input.string('Long', 'Mode', group = grp)
x = mode == 'Long' ? 1 : 0
if bar_index == 2
    log.info(str.format('close={0,number,#.##} n={1} pct={2,number,percent}', close, bar_index, 0.25))
    log.warning('mode ' + mode + ' ' + str.tostring(close, '#.#'))
plot(x)
plot(dayofweek(0))";
    let (p, _) = run_on(code, &bars(3));
    assert_eq!(p.plots[0].values[2], 1.0);
    assert_eq!(p.plots[1].values[0], 5.0); // 1970-01-01 was a Thursday
    let c = bars(3)[2].close;
    let logs: Vec<_> = p.logs.iter().map(|l| (l.level, l.msg.clone())).collect();
    assert_eq!(logs[0], ("info", format!("close={} n=2 pct=25%", fmt_num(c, Some("#.##")))));
    assert_eq!(logs[1], ("warning", format!("mode Long {}", fmt_num(c, Some("#.#")))));
    assert_eq!(fmt_num(1.5, Some("#.##")), "1.5");
    assert_eq!(fmt_num(1.0, Some("0.00")), "1.00");
    assert_eq!(fmt_num(2.0, None), "2");
}

#[test]
fn declaration_settings_and_orders_on_close() {
    let code = "strategy('x', initial_capital = 5000, commission_value = 0.1, default_qty_type = strategy.fixed, default_qty_value = 2, process_orders_on_close = true, pyramiding = 3)
if bar_index == 3
    strategy.entry('L', strategy.long)";
    let p = compile(code);
    let mut s = settings();
    let note = p.apply_decl(&mut s).unwrap();
    assert!(note.contains("initial_capital = 5000") && note.contains("process_orders_on_close = true") && note.contains("pyramiding = 3"));
    assert_eq!((s.initial_capital, s.commission_pct, s.qty_type, s.qty, s.process_orders_on_close, s.pyramiding), (5000.0, 0.1, QtyType::Fixed, 2.0, true, 3));
    let mut p = p;
    let b = bars(8);
    let r = run(&b, &s, &mut p).unwrap();
    // filled at the signal bar's close (+1 tick slippage), not the next open
    assert_eq!(r.trades[0].entry_time, b[3].time);
    assert!((r.trades[0].entry_price - (b[3].close + 0.01)).abs() < 1e-9);
}

#[test]
fn if_else_chain_and_position_size() {
    let code = "
strategy('x', overlay=true)
fast = ta.sma(close, 5)
slow = ta.sma(close, 20)
if ta.crossover(fast, slow)
    strategy.entry('L', strategy.long)
else if ta.crossunder(fast, slow) and strategy.position_size > 0
    strategy.close('L')
plot(strategy.position_size)";
    let (p, r) = run_on(code, &bars(200));
    assert!(p.decl.overlay);
    assert!(r.metrics.total_trades > 2);
    assert!(r.trades.iter().all(|t| t.direction == "Long"));
    assert!(r.trades.iter().take(r.metrics.total_trades).all(|t| t.exit_reason == "Signal"));
}

#[test]
fn exit_levels_and_line_continuation() {
    let code = "fast = ta.ema(close, 5)\nslow = ta.ema(close,\n     15)\nif ta.crossover(fast, slow)\n    strategy.entry('L', strategy.long)\n    strategy.exit('X', 'L', profit = 200, loss = 100)";
    let (_, r) = run_on(code, &bars(200));
    let closed = &r.trades[..r.metrics.total_trades];
    assert!(!closed.is_empty() && closed.iter().all(|t| t.exit_reason == "TP" || t.exit_reason == "SL"));
    for t in closed.iter().filter(|t| t.exit_reason == "TP") {
        assert!(t.exit_price >= t.entry_price + 2.0 - 1e-9); // limit price, or better on a gap
    }
}

#[test]
fn helpful_errors_and_warnings() {
    let e = |c: &str| Pine::compile(c, chart()).err().unwrap();
    assert!(e("plot(foo)").contains("unknown identifier 'foo'"));
    assert!(e("x = request.security_lower_tf(syminfo.tickerid, '1', close)").contains("unsupported function"));
    assert!(e("x := 1").contains("must be declared"));
    assert!(e("break").contains("outside a loop"));
    assert!(e("m = matrix.new<float>(2, 2)").contains("unsupported function"));
    let warns = |c: &str| compile(c).warnings;
    assert_eq!(warns("if close > open\n    strategy.exit('X', stop = close - ta.atr(14))").len(), 1);
    assert_eq!(warns("a = ta.atr(14)\nb = close > open ? a : ta.sma(close, 5)").len(), 1);
    assert!(warns("a = ta.atr(14)\nif close > open\n    strategy.exit('X', stop = close - a)").is_empty());
}

#[test]
fn timezones_casts_and_trade_info() {
    // 2024-07-01 13:30 UTC = 09:30 New York (EDT) = 14:30 London (BST); 2024-12-02 14:30 UTC = 09:30 EST
    let summer = 1_719_840_600;
    let winter = 1_733_149_800;
    let b = |utc: i64| Bar { time: utc - 4 * 3600, utc: Some(utc), open: 1.0, high: 2.0, low: 0.5, close: 1.5, ..Default::default() };
    let code = "
const string TZ = 'America/New_York'
int hhmm = hour(time, TZ) * 100 + minute(time, TZ)
plot(hhmm)
plot(hour(time, 'Europe/London'))
plot(hour(time, 'GMT+2'))
plot(hour)
plot(int(-2.7))
plot(bool(3))
f(float d) =>
    int q = 1
    if d > 0
        q := int(math.floor(250 / d))
    math.max(q, 1)
plot(f(40))
if bar_index == 0
    strategy.entry('L', strategy.long, 2)
if bar_index == 1
    strategy.close('L')
if bar_index == 2 and strategy.closedtrades > 0
    log.info('closed {0} {1} pnl {2,number,#.##} {3}', strategy.closedtrades.entry_id(0), strategy.closedtrades.size(0), strategy.closedtrades.profit(0), strategy.closedtrades.entry_time(0) > 0 ? 'timed' : 'untimed')";
    let mut p = Pine::compile(code, Chart { symbol: "MNQ".into(), tf: "1m".into(), tz: Some("America/New_York".into()) }).unwrap();
    let bars = [b(summer), b(summer + 60), b(winter), b(winter + 60)];
    let s = Settings { qty_type: QtyType::Fixed, qty: 1.0, commission_pct: 0.0, slippage_ticks: 0.0, pointvalue: 2.0, ..settings() };
    run(&bars, &s, &mut p).unwrap();
    let v = |k: usize, i: usize| p.plots[k].values[i];
    assert_eq!((v(0, 0), v(0, 2)), (930.0, 930.0)); // DST handled
    assert_eq!((v(1, 0), v(1, 2)), (14.0, 14.0)); // London: BST in July, GMT in December
    assert_eq!(v(2, 0), 15.0);
    assert_eq!(v(3, 0), 9.0); // no timezone: the exchange wall clock
    assert_eq!((v(4, 0), v(5, 0), v(6, 0)), (-2.0, 1.0, 6.0));
    let msg = &p.logs[0].msg;
    // entry at bar 1 open (1.0), exit at bar 2 open (1.0) -> flat trade; size is signed qty
    assert_eq!(msg, "closed L 2 pnl 0 timed");
}

#[test]
fn tables_and_positions() {
    let code = "
indicator('t', overlay = true)
var position = 'Top Right' == 'Top Right' ? position.top_right : position.bottom_left
var table tb = table.new(position, 2, 3, bgcolor = color.new(color.black, 20), border_width = 1)
if barstate.islast
    table.cell(tb, 0, 0, 'Metric', bgcolor = color.blue, text_color = color.white, text_size = size.small)
    tb.cell(1, 0, str.tostring(close, '#.##') + '%', text_color = color.green)
    table.merge_cells(tb, 0, 2, 1, 2)
    table.cell(tb, 0, 2, 'merged')";
    let b = bars(5);
    let (p, _) = run_on(code, &b);
    let t = &p.drawings(&b).tables[0];
    assert_eq!((t.position, t.cells.len(), t.cells[0].len()), ("top_right", 3, 2));
    assert_eq!((t.cells[0][0].text.as_str(), t.cells[0][0].size, t.cells[0][0].bg.as_deref()), ("Metric", 2, Some("rgba(33,150,243,1.000)")));
    assert_eq!(t.cells[0][1].text, format!("{}%", fmt_num(b[4].close, Some("#.##"))));
    assert_eq!((t.cells[2][0].colspan, t.cells[2][1].hidden), (2, true));
    let err = Pine::compile("x = table.new(position.top_left, 1, 1)\ntable.cell(x, 3, 0, 'a')", chart()).unwrap();
    let mut err = err;
    assert!(run(&bars(1), &settings(), &mut err).err().unwrap().contains("outside"));
    assert!(Pine::compile("c = color.cyan", chart()).err().unwrap().contains("not a Pine color"));
}

#[test]
fn strings_pass_through_user_functions() {
    let code = "strategy('s')
f(bool up, string why) =>
    msg = why + ' now'
    if up
        strategy.entry(why, strategy.long)
    log.info('{0} {1}', msg, why == 'go long' ? 1 : 0)
    true
if bar_index == 1
    f(true, 'go long')
if bar_index == 3
    f(false, 'skip')";
    let (p, r) = run_on(code, &bars(6));
    assert_eq!(r.trades[0].entry_signal, "go long");
    let msgs: Vec<&str> = p.logs.iter().map(|l| l.msg.as_str()).collect();
    assert_eq!(msgs, vec!["go long now 1", "skip now 0"]);
}
