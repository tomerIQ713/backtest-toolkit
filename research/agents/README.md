# Autonomous strategy-discovery loop

A multi-agent loop that proposes, pre-registers, codes, judges, audits and learns from trading hypotheses built on this
project's research (`research/FINDINGS.md`), until one strategy passes the full bar or the budget runs out.

You can also use only the Judge: write a card (`state/cards/<id>.json`) and its code (`strategies/<id>.pine`) yourself,
then run `bash research/agents/run_card.sh <id>`. `EXAMPLE-01` shows both formats.

## Design principles

1. **No LLM grades a strategy.** The Judge (`judge.mjs`) is deterministic code with the pass bar fixed before any
   agent ran. Agents propose, build and review. They never score their own work.
2. **Pre-registration.** A hypothesis card (rules, market, inputs, neighbourhood, prediction, falsifier) is frozen
   before it is coded. It can't be changed after it's been judged. A revision is a new card and counts as a new test.
3. **The holdout is rationed.** The Judge evaluates 2025-26 only for strategies that already passed on 2021-24
   (2019-24 for options). Failed ideas never produce holdout numbers, so the agents can't overfit to them. Every look
   at the holdout is counted (`holdoutLooks`).
4. **Single writer.** Agents are read-only. They return JSON or text, and the Orchestrator writes every file and runs
   every command. Agents can't race, can't touch the judge, and can't see what they shouldn't.
5. **Everything is on disk.** The loop resumes from `state/` after any interruption.

## Agents

| # | Agent (definition) | Receives | Decides | Passes on |
|---|---|---|---|---|
| 0 | **Orchestrator** (the main Claude session) | the budget, `state/` | which stage runs next; retries; when to stop | tasks for each agent; writes all files |
| 1 | **Scout** (`.claude/agents/strategy-scout.md`) | FINDINGS.md, ledger, lessons, data catalog | which hypotheses are worth a test (exploit near-misses, explore new mechanisms) | 6 draft hypothesis cards (JSON) |
| 2 | **Critic** (`strategy-critic.md`) | the drafts, ledger, engine notes | approve / reject each card: lookahead, duplicate, untestable, data missing, too few trades expected | up to 4 frozen cards + rejection reasons |
| 3 | **Coder** (`pine-coder.md`, one per card, in parallel) | one frozen card, engine notes, example strategies | how to implement the rules exactly in the engine's Pine subset | a `.pine` file; on a compile error, a fixed file |
| 4 | **Judge** (`judge.mjs`, code) | card + `.pine` | compile → discovery gate → final bar | a verdict row in `state/ledger.jsonl` + an agent-safe report |
| 5 | **Auditor** (`strategy-auditor.md`) | a card that passed the discovery gate, its code, its report | ACCEPT / REJECT: does the code match the card? lookahead, repainting, leakage, a few trades carrying the result | an audit verdict with evidence |
| 6 | **Librarian** (`research-librarian.md`) | the round's cards, verdicts, audits, compile errors | what the loop has learned; what the next round should try | updated `lessons.md`, new engine notes, a FINDINGS.md entry |

### Flow of one round

```
Scout -> 6 drafts -> Critic -> <=4 frozen cards -> Coders (parallel) -> Judge compile
      -> (compile error -> the same Coder fixes it, <=3 tries) -> Judge judge
      -> discovery pass? -> Auditor -> final pass + ACCEPT -> strategies/  (STOP: success)
      -> Librarian -> lessons.md / engine_notes.md / FINDINGS.md -> next round's Scout
```

### Pass bars (fixed in `judge.mjs`)

- **Discovery gate** (data before 2025 only): >= 70 trades, PF >= 1.3, max DD < 20%, >= 70% of the neighbourhood
  profitable, PF >= 1.15 at 2x costs, better than a random-entry control (p < 0.05).
- **Final bar** (`research/lab.mjs`'s bar on all data): >= 100 trades, PF >= 1.5, DD < 20%, holdout (2025-)
  PF >= 1.3 on >= 30 trades, >= 70% of the neighbourhood profitable, PF >= 1.2 at 2x costs, control p < 0.05.
- **Working strategy** = final pass + Auditor ACCEPT.
- **Options mode** (`SPY-STRADDLE`): 2x costs = another 5% of the credit per straddle; the control draws random days
  from the real straddle table.

## Stopping

- **Success:** one strategy is final-pass + ACCEPT. It is copied to `strategies/` and reported.
- **Budget:** the number of rounds you give the Orchestrator (e.g. "run 3 rounds").
- **Exhaustion:** 2 rounds in a row with no discovery pass and no near-miss (PF >= 1.2 with >= 70 trades).

The end report states the number of hypotheses tested and the holdout looks, so any pass is read against how many
tries it took.

## Error handling

| Failure | Response |
|---|---|
| Agent output isn't the required JSON | ask the same agent once more (SendMessage) quoting the parse error; then drop the item and log it |
| Pine compile / engine error | the same Coder gets the exact error, up to 3 tries; then the card is `unbuildable` and the missing feature goes to `engine_notes.md` |
| Card input titles don't match the code | the Judge reports the missing titles; sent back to the Coder like a compile error |
| Zero trades before 2025 | treated as a compile-stage bug and sent back to the Coder (logic error, not a result) |
| Server / network error | the Judge retries 4 times with backoff (5, 10, 20 s); then the Orchestrator pauses the loop and reports |
| Judge crash on one card | the card is marked `judge-error`; the round continues |
| Permission checker gives no verdict | retry once; after repeated failures stop and tell the user (never work around it) |
| Interrupted session | the next run resumes: frozen cards without a verdict are coded or judged, verdicts are never redone |

## How it improves

- **`state/lessons.md`**: the Librarian keeps a failure taxonomy (no edge, too few trades, cost-killed,
  neighbourhood-fragile, random-like, holdout decay, unbuildable), per-family results and near-misses. The Scout must
  read it and spend at least half its cards on the most promising families and at least one on an untried mechanism
  (explore / exploit, like a bandit).
- **`state/engine_notes.md`**: every compile error adds a rule. Coders read it first, so the same mistake isn't made
  twice.
- **Critic memory:** rejection reasons are logged in the ledger. Repeats become Scout rules in `lessons.md`.
- **Ledger:** all tested ideas are in `state/ledger.jsonl`. The Scout and Critic reject near-duplicates.
- **Multiple testing:** the holdout-look counter, and the rule that a revision is a new test, keep the success
  criterion honest as the loop runs longer.

## Files

```
research/agents/judge.mjs            deterministic judge
research/agents/state/cards/*.json   frozen hypothesis cards
research/agents/strategies/*.pine    coded hypotheses
research/agents/state/ledger.jsonl   one verdict per judged card (append-only)
research/agents/state/lessons.md     Librarian-maintained learning
research/agents/state/engine_notes.md  Coder knowledge base (grows from compile errors)
research/agents/state/report_<id>.json  the Judge's report per card; drafts/ = Scout drafts + Critic output
.claude/agents/*.md                  the five agent roles
```

## Running it

In a Claude Code session in this repo, with the app running (`npm run dev`, `localhost:5173`) and the data for the
card's market downloaded (see the main README), say: *"Run the strategy-discovery loop (research/agents/README.md),
round 1"*. The Orchestrator reads `state/`, spawns the agents in the order above and stops by the rules.

To judge one card by hand: `bash research/agents/run_card.sh EXAMPLE-01` (compile, then judge, then a one-line
summary). `node research/agents/judge.mjs compile|judge|diag <id>` runs a single stage.

## Data catalog (what a card may use)

| Symbol | TF | History | Notes |
|---|---|---|---|
| QQQ-AL | 5m 15m 30m 1h | 2021-01 .. | Alpaca SIP, regular session only |
| NAS100-DK, US500-DK | 5m 15m 30m 1h | 2021-01 .. | Dukascopy cash-index CFDs, ~24h |
| XAUUSD-DK | 5m 15m 30m 1h | 2021-01 .. | gold spot |
| GBPUSD-HD, GBPJPY-HD | 5m 15m 30m 1h | 2022-01 .. | FX (HistData, bid only, zero volume) |
| SPY-STRADDLE | 1D | 2019-02 .. | options mode: each SHORT entry = a real short ATM straddle held to expiry, qty = contracts |
| SPY, QQQ, SVXY, SPX, NDX | 1D | ~5 years | Yahoo |
| GEX, DIX, GEXPCT | 1D | 2011 .. | via `request.security("GEXPCT", "1D", close)`; D's value is published after D's close |
| VIX, VIX9D | 1D | 1990 / 2011 .. | Cboe |
| VXN | 1D | 2009 .. | Cboe Nasdaq-100 30-day implied vol (OHLC) |
| GVZ | 1D | 2009 .. | Cboe gold (GLD) 30-day implied vol (close only) |

Every row needs its data downloaded first (nothing is shipped): see "Getting data" in the main README.
