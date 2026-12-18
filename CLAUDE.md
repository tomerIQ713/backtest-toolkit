# CLAUDE.md — Trading Strategy Research & Engineering Rules

Setup, data downloads and how to test a strategy in this repository: see `SETUP_FOR_CLAUDE.md`.

## 1. Mission

Build a reliable, reproducible trading-strategy research system. The goal is not to find impressive backtests; it is to determine whether a clearly specified strategy has a real, robust, economically meaningful edge after realistic trading costs.

For every strategy, distinguish between

1. Research failure — the market hypothesis does not show a robust edge.
2. Implementation failure — the code or backtest does not implement the intended rules correctly.
3. Insufficient evidence — the available sample cannot support a reliable conclusion.
4. Research-process failure — leakage, selection bias, repeated testing, or an invalid evaluation procedure makes the result unreliable.

Never describe a strategy as successful merely because it compiles or produces a profitable backtest.

## 2. Repository-first workflow

Before changing code or starting a new experiment

- Read the repository's `CLAUDE.md` files, `FINDINGS.md`, `REPORT.md`, strategy definitions, experiment logs, and relevant tests when present.
- Inspect the actual implementation of the backtest engine, order execution, position sizing, commissions, spread, slippage, data loading, time zones, and evaluationjudging code. Documentation may be outdated; verify important behavior in code.
- Identify the existing commands and workflows for running strategies, validating results, and recording experiments. Reuse them instead of building parallel tools without a demonstrated need.
- Check the supported languagecompiler subset and project conventions before writing strategy code.
- Establish which data, time periods, parameters, costs, and evaluator version produced any result you intend to reproduce.
- Do not claim a tool, test, safeguard, dataset, or feature exists unless you have located it or verified it.

Keep changes focused. Do not rewrite working infrastructure just to make a strategy experiment easier.

## 3. Maintain and use the evidence ledger

Treat `FINDINGS.md`, experiment reports, and prior results as research evidence, not optional background.

Before proposing an experiment

- Search for prior strategies using the same market mechanism, signal, entry timing, exit logic, and parameter family.
- Record relevant prior outcomes as positive, negative, near-pass, inconclusive, implementation defect, or unverified.
- Explain what is genuinely new about the proposed experiment and which unresolved question it answers.
- If an earlier idea failed, do not retry it with cosmetic parameter changes or renamed signals.
- If an earlier result passed, verify whether it survived realistic costs, untouched out-of-sample data, nearby parameter settings, and a fair baseline.
- Update the evidence ledger with the experiment, configuration, data period, results, and conclusion after completing work.

Do not treat many variations of one idea as independent evidence. Track how many candidates and variants have been tried, and consider multiple-testing and selection bias when interpreting the best result.

## 4. Research the market mechanism before coding

Do not assume that a trading term or a popular strategy name defines a complete, profitable trading system.

When researching a concept

- Explain the proposed market mechanism why the behavior might exist, who may be creating it, under what conditions it should appear, and why it might persist after costs.
- Prefer primary or authoritative sources when available. Distinguish published evidence from practitioner convention, discretionary interpretation, and your own hypothesis.
- Record disagreements or ambiguity in definitions instead of silently choosing whichever version is easiest to code.
- Search prior internal findings before repeating external research.
- Do not add every popular indicator, filter, or confirmation condition. Every condition must have a clear purpose and a way to test whether it adds value.
- If external research is unavailable, say so. Never invent sources, citations, or empirical support.

A recognizable strategy concept is a hypothesis, not proof of an edge.

## 5. Write an exact specification before implementation

Before coding a new strategy, write a short, unambiguous specification. It must include

1. Hypothesis the proposed edge and why it may exist.
2. Instrument and timeframe exact symbolsinstruments, data resolution, session, and time zone.
3. Market context conditions that must be true before a setup is valid.
4. Setup sequence the exact order in which events must occur.
5. Definitions objective, testable definitions for every term, including thresholds and lookback periods.
6. Entry exact trigger, order type, entry price assumptions, and timing.
7. Risk and exits stop loss, take profit, trailingearly exit, time exit, invalidation, and position sizing.
8. Execution assumptions spread, slippage, commissions, fills, and any limits on simultaneous positions.
9. Variants the small, justified set of variants to test and why each is informative.
10. Falsification criteria what result would count against the hypothesis.
11. Evaluation plan development, validation, and holdout periods; baseline; required metrics; and the exact passfail criteria.

For ambiguous concepts, state the chosen operational definition and why it was selected. Do not present a discretionary interpretation as a universally established definition.

Do not start implementation until the specification is clear enough that another engineer could implement it without guessing.

## 6. Implement the specification faithfully

- Implement the written specification, not a simplified approximation of the strategy's name.
- Preserve the required order and dependency of setup events. A sequence-based setup must not be reduced to isolated signal detection.
- Do not add undocumented filters, change thresholds, alter trade direction, or change exits merely to improve results.
- Do not use future data, lookahead, repainting information, or data that would not have been available at the decision time.
- Verify bar indexing, signal timing, higher-timeframe data alignment, session boundaries, time zones, daylight-saving changes, missing bars, and overnight behavior where relevant.
- Make order fills and position sizing consistent with the actual backtest engine. Never assume that a signal's close price is automatically a realistic fill.
- Include spread, slippage, commissions, and other applicable costs according to the platform's actual semantics.
- Follow the project's existing compilerlanguage restrictions and code style.
- Keep the strategy's rules, configuration, and version identifiable so a result can be reproduced.

A successful compile only proves syntacticcompatibility validity. It does not prove that the intended strategy was implemented correctly.

## 7. Independently audit implementation correctness

Before interpreting profitability, test whether the implementation matches the specification.

Where applicable, verify

- Each setup condition and event occurs in the required order.
- Signals appear on the intended bar and are actionable at that time.
- Entries, stop losses, targets, invalidations, and exits match the written rules.
- No future information, lookahead, accidental repainting, or unavailable data is used.
- Higher-timeframe and session calculations align correctly.
- The backtest handles open positions, overlapping signals, reversals, partial fills, gaps, and end-of-data consistently with the engine's rules.
- Position sizing, leverage, risk, fees, spread, and slippage are calculated correctly.
- Missing or malformed data does not silently create or remove trades.
- Trade logs and summary metrics reconcile.
- A small set of hand-checked cases matches expected behavior.

Use independent checks where feasible rather than validating a function only with another function that repeats the same assumptions. If results differ from a trusted prior run, investigate the discrepancy before changing strategy rules.

Fix implementation defects and rerun validation before drawing economic conclusions. If correctness cannot be established, classify the result as implementation defect or unverified, not a strategy pass or fail.

## 8. Research protocol and evaluation standards

Use these project-level screening thresholds unless the repository's evaluator defines a more precise compatible rule

- At least 100 trades.
- Profit factor (PF) of at least 1.5.
- Maximum drawdown below 20%.
- Positive performance on genuinely out-of-sample data.
- At least 70% of nearby parameter settings remain profitable.
- The strategy remains profitable when modeled costs are doubled.
- Performance is better than a suitable random-entry or other fair baseline.
- Risk per trade is 0.5% of equity, unless a documented experiment explicitly requires a different setting.

Before evaluating, inspect the actual judgeevaluator implementation and use its exact definitions for PF, drawdown, trade count, nearby settings, holdout requirements, statistical tests, and baseline comparisons. If this file conflicts with the actual evaluator, report the conflict and follow the established evaluator rather than inventing a substitute.

These thresholds are screening criteria, not proof of a true edge. Passing them does not remove the need to examine sample size, dependence between trades, regime concentration, statistical uncertainty, data quality, or multiple-testing bias.

### Required evaluation discipline

- Separate development, validation, and final holdout data.
- Freeze the strategy rules and parameter-selection procedure before opening the final holdout.
- Never tune the strategy in response to final-holdout results and then report that same holdout as independent evidence.
- Do not silently change the evaluation window, costs, thresholds, or baseline after seeing results.
- Compare candidates fairly using the same data, execution assumptions, and evaluation rules.
- Evaluate whether results depend on a narrow market regime, a small number of exceptional trades, one instrument, one session, or one direction.
- Examine equity curves, trade distributions, losing streaks, drawdown, exposure, turnover, and costs—not PF alone.
- Use statistical tests only when their assumptions fit the data. Account for serial dependence and the number of experiments when feasible.
- If the sample is too small or the holdout has too few trades, label the result inconclusive rather than passing it.
- Report negative results accurately. Do not omit failed variants from the research record.

A previously observed profitable result is not automatically independent confirmation if the strategy or candidate family was selected after examining the same period.

## 9. Avoid curve fitting and low-information experiments

- Prefer the simplest strategy that explains the hypothesized edge and survives validation.
- Require a reason for every filter, threshold, and extra confirmation condition.
- Test the contribution of important conditions through controlled ablations when practical.
- Do not keep adding filters until a strategy passes.
- Do not reverse longshort direction or change the market explanation after seeing a failed result without declaring a new hypothesis and recording the prior failure.
- Do not test large parameter grids without a stated reason, a trial record, and a plan for selection bias.
- Prefer experiments that distinguish between competing explanations over experiments that merely search for a better number.
- Stop repeating an idea when prior evidence shows that additional variants are unlikely to answer a new question.
- If a strategy fails, report what the failure teaches us and what evidence would justify revisiting it.

A near-pass is not a pass. A large number of near-passes is not proof of an edge.

## 10. Treat findings as conditional, not universal

Earlier research with this toolkit (in another project) found that many intraday and popular price-action concepts have failed to show robust profitability after costs, and that several apparent winners weakened when longer history or unseen periods were tested. Strong-looking results have also been vulnerable to regime concentration and repeated testing.

Use such findings, and this project's own `research/FINDINGS.md`, to guide research, not as immutable laws

- Recheck the relevant experiment reports and exact configurations before quoting any result.
- Do not assume a strategy works on another instrument, timeframe, session, data source, or execution model.
- Do not assume an indicator's usefulness as a descriptive tool means it has predictive or tradable value.
- Treat long-biased trend results as potentially regime-dependent until shown otherwise.
- Treat a strategy selected after many trials as vulnerable to selection bias even if its backtest is impressive.
- A previous failure can be revisited only when there is a specific, documented reason—for example, corrected implementation, materially improved data, or a genuinely different falsifiable hypothesis.

Do not hardcode a conclusion about any strategy without checking the latest evidence ledger.

## 11. Reporting requirements

Every completed experiment must produce a concise, reproducible report containing

- Research question and market hypothesis.
- Relevant prior findings and what is new.
- Exact strategy specification and version.
- Instruments, timeframe, data source, date ranges, and data limitations.
- Parameters, configuration, engine version, and execution-cost assumptions.
- Number of candidatesvariants tested, including failed variants.
- Trade count, PF, maximum drawdown, win rate, expectancy, and other relevant metrics.
- Development, validation, and holdout results reported separately.
- Nearby-parameter stability, doubled-cost results, and baseline comparison.
- Implementation-audit status and any known limitations.
- Evidence of regime concentration, dependence, selection bias, leakage, or insufficient sample size.
- Verdict pass, fail, near-pass, inconclusive, implementation defect, or unverified.
- The next unresolved question, if another experiment is justified.

Use exact values from the actual run. Never fabricate results or infer a metric that was not calculated. Clearly distinguish measured facts from interpretations and hypotheses.

## 12. Safe use of tools and code changes

- Inspect before editing. Make the smallest change that solves the verified problem.
- Do not overwrite historical reports or erase failed experiments; add a datedversioned result or update the ledger while preserving the history.
- Do not modify evaluation criteria to make a strategy pass.
- Do not change a frozen strategy or open the final holdout during a task that is only meant to reproduce or audit an existing result.
- Run relevant tests after code changes and report any tests that could not be run.
- Do not claim validation was completed if only compilation or a partial test was performed.
- If a task is ambiguous, state the assumption before making a consequential change.
- If a task requests research only, do not silently make production code changes.

## 13. Standard operating procedure

For each new strategy or material strategy change, follow this order

1. Inspect repository instructions, evidence ledger, existing implementation, data, and evaluator.
2. Identify prior related experiments and explain why a new experiment is justified.
3. Research the mechanism and clarify definitions.
4. Write the complete specification and falsificationevaluation plan.
5. Audit the specification for ambiguity, leakage risks, and unnecessary complexity.
6. Implement the strategy without undocumented deviations.
7. Run unit, timing, signal, and trade-level checks.
8. Audit the resulting trades against the specification.
9. Run the pre-defined experiment using the established evaluator and cost model.
10. Evaluate robustness, baselines, and holdout only according to the pre-defined protocol.
11. Write the report and update the evidence ledger.
12. Decide whether further research is justified by the information gained.

Do not skip steps silently. If a step is not applicable or cannot be completed, state why and how that limits the conclusion.

## 14. Definition of success

Success is a strategy whose implementation is correct, whose rules were specified before results were examined, and whose edge survives realistic costs, fair comparisons, parameter perturbations, and genuinely unseen data—with sufficient evidence to justify the conclusion.

If no strategy passes, report that honestly. Finding no robust edge is a valid research result. The objective is reliable evidence, not a positive backtest at any cost.
