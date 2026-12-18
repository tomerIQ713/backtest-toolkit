"""One-line summary of a Judge report: python research/agents/summarize.py <id> [...]"""
import json, sys
for i in sys.argv[1:]:
    r = json.load(open(f'research/agents/state/report_{i}.json'))
    if r['stage'] == 'compile':
        print(i, 'COMPILE', r.get('error')); continue
    d = r['discovery']; f = r.get('final')
    bp = f" base p {d['baselineP']:.3f}" if d.get('baselineP') is not None else ''
    print(f"{i} {r['stage']} {'PASS' if r['pass'] else 'fail'} {r['failed']} | disc n {d['trades']} PF {d['pf']:.2f} Sharpe {d.get('sharpe',0):.2f} win {d['winRate']:.0f}% DD {d['maxDD']:.1f} 2x {d['pf2x']:.2f} "
          f"nb {d['nbProfitable']:.2f} ctl p {d['controlP']:.3f}{bp} L {d['long']:.2f} S {d['short']:.2f} {d['byYear']}"
          + (f" | FINAL n {f['trades']} PF {f['pf']:.2f} Sharpe {f.get('sharpe',0):.2f} DD {f['maxDD']:.1f} holdout n {f['holdout']['trades']} PF {f['holdout']['pf']:.2f} 2x {f['pf2x']:.2f} p {f['controlP']:.3f}"
             + (f" base p {f['baselineP']:.3f} basePF {f['baselinePF']:.2f}" if f.get('baselineP') is not None else '') if f else ''))
