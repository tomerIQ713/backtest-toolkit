# Setup and usage guide for Claude Code

Instructions for a Claude Code agent working in this repository. The human may just say "set this up" or "test my
strategy": follow this file. Research rules are in `CLAUDE.md`; read it too.

## 1. One-time setup

Check the tools first. If one is missing, tell the user how to install it; do not install system software without
asking.

```bash
node --version     # needs 22.18 or newer   (https://nodejs.org)
cargo --version    # Rust toolchain          (https://rustup.rs)
python3 --version  # optional: only for summarize.py and the options mode (needs pandas)
```

Then, in the repository root:

```bash
npm install
npm test           # builds the Rust engine (release), runs 50 Rust tests + 8 JS tests; all must pass
```

On Windows use Git Bash or WSL for the `.sh` scripts.

## 2. Start the app (needed by most research scripts)

```bash
npm run dev        # builds the engine, serves http://localhost:5173 (UI + /api)
```

Run it in the background and leave it running. `research/lab.mjs`, `research/agents/judge.mjs` and `run_card.sh` call
`http://localhost:5173/api/...` (override with `API=http://host:port`).

Quick check: `curl -s "localhost:5173/api/bars?symbol=QQQ&tf=1D" | head -c 200` returns bars.

## 3. Data

Nothing is shipped. Yahoo symbols (SPY, QQQ, NDX, SPX, XAUUSD (= GC=F), ...) are downloaded by the app on demand, but
Yahoo intraday history is short (5m/15m about 60 days, 1h about 2 years, daily about 5 years).

For multi-year intraday research, get long 1m history (stored in `data/history/`) from the ready-made copy on Hugging
Face FIRST. Do not backtest intraday strategies on Yahoo symbols, and do not start `npm run history` (hours per symbol)
while `get-data.sh` can work. It needs `HF_TOKEN=hf_...` in `.env` (ask the user for it if missing) and
`pip install huggingface_hub`:

```bash
./get-data.sh NAS100-DK       # one symbol in minutes; `./get-data.sh history` = all (~7 GB)
./get-data.sh ticks           # raw ticks: MT5 US100/XAUUSD (data/mt5/), Databento NQ order book (data/databento/), ~17 GB
```

Without a token, download from the original sources instead:

```bash
npm run history NAS100-DK     # one symbol; `npm run history` = all of them
```

| Symbol ids | Source | Notes |
|---|---|---|
| NAS100-DK, US500-DK, XAUUSD-DK, EURUSD-DK, ... | Dukascopy | slow and rate-limited: hours per symbol; resumable, rerun to continue |
| GBPUSD-HD, GBPJPY-HD | HistData | from 2022 |
| QQQ-AL | Alpaca | needs a free key in `.env`: `ALPACA_KEY_ID=...` and `ALPACA_SECRET_KEY=...` |

Daily data series (only if a strategy uses them): see "Getting data" in `README.md` (GEX/DIX, VIX family, order flow,
SPY options). Ask the user before starting multi-hour downloads, and tell them which ones the strategy needs.

## 4. Testing a strategy the user gives you

1. Save it as `strategies/<name>.pine`. The engine runs a SUBSET of Pine v5: read
   `research/agents/state/engine_notes.md` first and adapt only what the engine cannot run, telling the user what you
   changed. Never change the trading logic silently.
2. Make sure it compiles and trades: open it in the app's Strategy Tester, or run
   `node research/run.mjs strategies/<name>.pine --symbols <SYMBOL> --tfs <TF>`.
3. Quick checks (app running):
   ```bash
   node research/run.mjs     strategies/<name>.pine --symbols NAS100-DK --tfs 15m   # first 70% vs last 30% of bars
   node research/stress.mjs  strategies/<name>.pine NAS100-DK 15m '{}'              # 2x/3x costs, quarters, Monte Carlo
   node research/yearly.mjs  strategies/<name>.pine NAS100-DK 15m '{}'              # year by year vs the market
   node research/diagnose.mjs strategies/<name>.pine NAS100-DK 15m '{}'             # by direction, exit, NY hour
   ```
   The last argument sets inputs by their exact title, e.g. `'{"EMA length": 34}'`.
4. The formal verdict is the deterministic Judge (`research/agents/judge.mjs`):
   - Write a hypothesis card `research/agents/state/cards/<ID>.json` (copy `EXAMPLE-01.json`): market, exact rules,
     1-4 inputs whose titles match the code exactly, each with 2 neighbourhood values, a prediction and a falsifier.
     Freeze it BEFORE seeing results; a revision is a new card with a new id.
   - Put the code in `research/agents/strategies/<ID>.pine`.
   - `bash research/agents/run_card.sh <ID>` (compile -> judge -> summary). The report is written to
     `research/agents/state/report_<ID>.json` and a row appended to `state/ledger.jsonl`.
   - Discovery gate (data before 2025): >= 70 trades, PF >= 1.3, max DD < 20%, >= 70% of neighbours profitable,
     PF >= 1.15 at 2x costs, beats a random-entry control (p < 0.05). Only a discovery pass looks at the 2025+ holdout
     (final bar: >= 100 trades, PF >= 1.5, holdout PF >= 1.3 on >= 30 trades, PF >= 1.2 at 2x costs).
   - The Judge needs data before 2025, so intraday cards need the long history from step 3.
5. Report the exact numbers and a verdict (pass / fail / near-pass / inconclusive / implementation defect), as
   `CLAUDE.md` section 11 requires, and add an entry to `research/FINDINGS.md`.

## 5. The automated discovery loop (optional)

`research/agents/README.md` describes a loop where sub-agents (`.claude/agents/`) propose, code, judge and audit new
hypotheses. Start it only when the user asks ("run the strategy-discovery loop, round 1").

## 6. Troubleshooting

- `spawnSync engine/target/release/engine ENOENT`: run `npm run build:engine`.
- `fetch failed` / `ECONNREFUSED` from a research script: the app isn't running (step 2).
- `<ID> data missing: download ...`: the error names the file to download (step 3).
- `inputs missing (titles must match the card exactly)`: a card's input title differs from the Pine `input.*` title.
- `no trades before 2025`: the entry logic never fires, or the symbol has no pre-2025 data downloaded.
