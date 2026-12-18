"""Builds the straddle table the app's SPY-STRADDLE symbol books from (server/api.ts bookStraddles).
Needs the option data first:  node research/options_pull.mjs spy  &&  node research/options_pull.mjs chains
    python research/options_export.py   -> data/options/spy_straddles.json

For every trading day D (end-of-day quotes): nearest expiration >= 7 calendar days out; ATM strike = the strike whose
call and put mids are closest; sell call + put at the BID; settle |S_E - K| at SPY's close on the expiration date;
$0.65 per contract per leg.
"""
import json
from pathlib import Path
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
COMM = 0.65 / 100                  # $ per contract per leg, in $/share (1 contract = 100 shares)


def load():
    spy = pd.DataFrame(json.loads((ROOT / 'data/options/spy_daily.json').read_text())['rows'])
    spy['date'] = pd.to_datetime(spy.date)
    close = spy.set_index('date').close
    rows, seen, lines = [], set(), []
    for f in ('spy_chain.jsonl', 'spy_chain_sat2019.jsonl'):
        p = ROOT / 'data/options' / f
        if p.exists():
            lines += p.read_text().splitlines()
    for line in lines:
        rec = json.loads(line)
        if not rec['rows'] or rec['date'] in seen:
            continue
        seen.add(rec['date'])
        ch = pd.DataFrame(rec['rows'])
        for c in ('strike', 'bid', 'ask', 'delta'):
            ch[c] = ch[c].astype(float)
        D = pd.Timestamp(rec['date'])
        if D.dayofweek == 5:                     # 2019 snapshots are taken on Saturdays: Friday's closing quotes
            D -= pd.Timedelta(days=1)
        exp = sorted(e for e in ch.expiration.unique() if (pd.Timestamp(e) - D).days >= 7)
        if not exp:
            continue
        E = pd.Timestamp(exp[0])
        x = ch[ch.expiration == exp[0]]
        calls = x[x.call_put == 'Call'].set_index('strike')
        puts = x[x.call_put == 'Put'].set_index('strike')
        both = calls.index.intersection(puts.index)
        if len(both) == 0:
            continue
        mid = lambda df, k: (df.bid[k] + df.ask[k]) / 2
        K = min(both, key=lambda k: abs(mid(calls, k) - mid(puts, k)))
        cb, pb = calls.bid[K], puts.bid[K]
        if cb <= 0 or pb <= 0:
            continue
        credit = cb + pb
        s = close[close.index <= E]               # settlement: SPY close on the expiration date (or the last day before)
        if s.empty or s.index[-1] < E - pd.Timedelta(days=4) or E > close.index[-1]:
            continue
        S_E = s.iloc[-1]
        rows.append(dict(date=D, exp=E, settle=s.index[-1], K=K, S_E=S_E, credit=credit,
                         straddle=credit - abs(S_E - K) - 2 * COMM))
    if not rows:
        raise SystemExit('no option data with quotes yet (run research/options_pull.mjs first)')
    T = pd.DataFrame(rows).set_index('date').sort_index()
    return T[~T.index.duplicated()]


if __name__ == '__main__':
    X = load().reset_index()
    for c in ('date', 'exp', 'settle'):
        X[c] = X[c].dt.strftime('%Y-%m-%d')
    (ROOT / 'data/options/spy_straddles.json').write_text(X.to_json(orient='records'))
    print(f'exported {len(X)} straddles to data/options/spy_straddles.json')
