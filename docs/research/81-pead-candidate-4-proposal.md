# 81 — Candidate 4 (post-earnings drift): proposal and pre-declared grid

**Status:** PROPOSAL, DECISION FOR DAVID (2026-12-02, [#1785](https://github.com/dd-jp/samurai-trading-system/issues/1785), Step 1b, rulings S2–S7 in `docs/research/66-v2-grill-decisions.md`). Nothing is built and no trial is recorded. This document fixes the grid before any PEAD signal, reaction return, event list or strategy return has been computed. Every number below is an input that does not depend on the strategy's outcome: universe sizes, prices, ATR, dollar volume, whole-share holdability under the real sizing code, session counts and the MinBTL arithmetic. No call was made to SEC EDGAR.

## What this is

Candidate 4 of 5 under S2: post-earnings-announcement drift (PEAD) on US large caps at Alpaca. It follows candidate 1 (cross-asset trend, FAIL), candidate 2 (mean reversion, FAIL) and candidate 3 (volatility-targeted index hold, FAIL, trials 15 and 16, run 2026-10-18 and recorded on [#2002](https://github.com/dd-jp/samurai-trading-system/issues/2002#issuecomment-6267835646)). Candidate 5 (#1861) runs after it. Under S4 it runs whatever the earlier candidates returned.

The data route is the one S5 ruled on 2026-10-22: event dates and times from SEC EDGAR 8-K filings carrying item 2.02, and the surprise measured as the reaction-session return in excess of SPY on the Alpaca bars already stored (`docs/research/79-pead-earnings-data.md`). No consensus estimate is used.

**Expected outcome: FAIL.** Martineau (2022) finds no large-cap drift on the analyst-surprise measure since 2006. On the price-reaction measure, the replication reported in doc 79 gives t = 2.18 with all stocks and 1.43 without microcaps. This candidate trades the top 300 S&P 500 names by dollar volume over 2016–2025, long only. That is the segment and the period where the published evidence is weakest, and it keeps only half of the usual long-short spread. S4 runs it anyway, and the free route costs nothing.

## Read this first

1. **The MinBTL limit is already used up, so any grid exceeds it.** The machine-wide ledger on the Mac holds 17 counted trials (read below). This candidate's own window, 2016-04-05 to 2025-09-24 (9.47 years), gives a MinBTL limit of 17 at the 0.6 target Sharpe. Starting at Alpaca's first session, 2016-01-04, would give 18. Either way the smallest legal grid exceeds the limit: `backtestVerdict` refuses fewer than 2 trials (`server/apps/v2/backtest-verdict.ts`, PBO needs a pair), so the ledger goes to at least 19. Once candidate 5 runs it will be at least 21. The CLI reports the limit and does not enforce it. The DSR still deflates over every counted trial. This is question 1.
2. **Long-only keeps only the positive tail.** The rules-based candidates are CFD-free (doc 66, 2026-09-28) and shorts exist only as Saxo CFDs in the debate sleeve. PEAD can therefore buy only positive-reaction events. A large share of the published PEAD return comes from the short leg, so this design tests the weaker half of the anomaly. Every grid point below is long only.
3. **The hold length and the walk-forward embargo are coupled.** The run takes one embargo for all its trials (`CandidateRunSpec.embargo` in `server/apps/v2/backtest-cli.ts`), and the embargo must cover the longest hold. The window has 2,383 sessions, so each of 16 folds holds about 149. `foldRanges` (`server/apps/v2/evidence/momentum/folds.ts`) trims the embargo from both sides of every interior boundary. That leaves 128 sessions per interior fold at an embargo of 10, 108 at 20, 68 at 40 and 28 at 60. The textbook 60-session drift horizon is not usable with 16 folds. That is why the hold is fixed at 20 sessions below and the grid axis is the threshold instead.
4. **Whole-share sizing is not the constraint it was for candidate 2.** Sizing at £7,000 (the 70% share of £10,000) through the real `positionSizeShares` (`server/apps/v2/risk/position-size.ts`) at 0.5% risk and a 5 × ATR(20) stop, 248 of the top 300 names are holdable on 2025-09-24. Over 38 quarter-start dates from 2016-07-01 to 2025-09-24 the median is 267, the worst 166 (2020-04-01) and the best 295. Candidate 2's proposal measured 38 of 300 at £1,400. Full table in "Holdability" below.
5. **The CIK map and the EDGAR reader both wait on David's User-Agent string.** SEC refuses unidentified automated clients. The ticker file (company_tickers.json), the entity list (cik-lookup-data.txt) and every filing come from sec.gov, so build PRs (b) and (c) cannot fetch anything until David gives a contact string. Doc 79 measured that 600 of the 745 members since 2016-01-04 resolve through the ticker file and 145 need mapping by hand. 584 distinct names were ever in the top 300 on the 38 sampled dates, but the map and its refusal cover all 745 members, since the top 300 is re-ranked daily.
6. **The constituents file ends on 2026-08-18. This does not affect the backtest.** The run ends on 2025-09-24, more than eleven months before the file's last row. It matters only for paper, where `currentConstituents` (`server/apps/v2/data/bars.ts`) would keep serving the 2026-08-18 row. #2218 refreshes it.
7. **Overlap with candidate 2 cannot arise in paper.** Candidate 2 failed its trial and has no paper book. Doc 79 asked for the correlation if both reached paper. The recommendation is to report the daily-return correlation against candidate 2's selected backtest trial only if this candidate passes (question 9).

## Trial ledger, read 2026-12-02

Read with read-only `sqlite3` (`mode=ro`) from `~/samurai-research/samurai-v2-research.sqlite`. `npm run v2:trials` was not used, because it opens the store through the shared opener, which can write. <!-- cite-exempt: untracked — the machine-wide ledger lives outside the repo -->

| Trials | Candidate | Hashes | Recorded |
| --- | --- | --- | --- |
| 1–4 | momentum/lse (Session B seed) | `40a16c50…`, `f3767c30…`, `0a399d69…`, `03f66601…` | 2026-09-26 |
| 5–8 | momentum/us (Session B seed) | `763abd04…`, `fbb804dd…`, `632bea23…`, `e121183f…` | 2026-09-26 |
| 9–10 | cross-asset-trend (first run, `0e113d39`) | `18f04f50a183625e`, `26a1eb88925a84e3` | 2026-09-28 |
| 11–12 | cross-asset-trend (Mac re-run, new hashes since #1815 joined the run identity) | `039ee8786818d43b`, `043b721456d8d5e0` | 2026-10-12 |
| 13–14 | mean-reversion | `478efb348a94f03d`, `7cec20c3ae4bd18c` | 2026-10-13 |
| 15–16 | vol-target-index | `af1c47710daf23f4`, `c3839566e157ce07` | 2026-10-18 |
| 17 | vol-target-sizing (#1860) | `8a6c1e64731b2058` | 2026-10-22 |

Doc 66 records "12 before, 14 after" for candidate 3. That count was made before candidate 1's Mac re-run (pre-live items ruling 6 of 2026-10-02) added rows 11–12, and before the #1860 sizing trial added row 17. The Mac ledger, the one a counted run writes to, holds 17. Rows 9–10 and 11–12 are candidate 1's same two parameter sets, re-hashed once #1815's entry offset joined the run identity. Counting both pairs was ruled and stays, but it is why the ledger sits exactly at this window's limit.

## Reused and new

| Reused as built | New for this candidate |
| --- | --- |
| The `Sleeve` contract, `runBacktest`, `recordTrials` and the trial ledger (`server/apps/v2/backtest.ts`, `server/apps/v2/trial-ledger.ts`) | The CIK map, its verification and its coverage refusal (PR b) |
| `backtestVerdict`'s DSR, PBO, 40% haircut, 2× cost, one-bar-delay, random-entries and regime-split checks (`server/apps/v2/backtest-verdict.ts`, `server/apps/v2/look-ahead-canary.ts`, `server/apps/v2/random-canary.ts`) | The EDGAR event reader, with an injectable User-Agent, rate limit, cache and fixtures (PR c) |
| `liquidityCore`'s point-in-time top 300 by 20-day dollar volume (`server/apps/v2/signal/universe.ts`), as candidate 2 uses it | The derived event table (one row per kept event), committed, with its sha256 in the trial config |
| `baseRead` and its raw-terms ATR(20) (`server/apps/v2/signal/bar-quality.ts`) | The reaction-window rule, the trailing event pool and its percentile threshold |
| `positionSizeShares`, the 10% position cap, the D8 volume cap, the gross-cash gate | The PEAD sleeve and its benchmark, in the house style of `server/apps/v2/signal/mean-reversion.ts` |
| The point-in-time constituents (`data/bars/sp500-constituents.csv`) and doc 70 §2.3–2.4's sell-at-last-close rule for a name whose bars end | A `pead` entry in `server/apps/v2/backtest-cli.ts`, with its window, embargo and capital |
| Alpaca fees and `data/bars/alpaca-spreads.csv` half-spreads, at 1× and 2× | |
| The 50 bps entry limit through the decision close (`docs/research/72-entry-limit-offset.md`, #1815) | |
| `windowCovered`'s 95% coverage rule on every read window (postmortem §2) | |

## Design

| Item | Pre-declared value |
| --- | --- |
| Event | An 8-K (not 8-K/A) whose items include 2.02, filed by a CIK that maps to a point-in-time S&P 500 member. |
| De-duplication | One event per fiscal quarter, implemented as a 45-calendar-day refractory window: a 2.02 filing within 45 days after a kept one from the same CIK is dropped. EDGAR's 8-K metadata carries no fiscal period. A pre-announcement after quarter end is kept and the release that follows it is dropped, since the first disclosure about the quarter is the price-relevant one. |
| Share classes | One position per CIK. When a CIK maps to two members on the event date (GOOGL/GOOG, FOXA/FOX, NWSA/NWS), the event attaches to the class with the higher 20-day dollar volume. |
| Reaction window | From the close of the last session before the acceptance's calendar day to the close of the first session whose 16:00 New York time falls after the acceptance time. The cut is 16:00 on every session, early-close days included, since the in-tree calendars record no early closes. Accepted before 16:00 on a session day d: session d alone. Accepted at or after 16:00 on d: sessions d and d+1 (the after-close case, plus a release made before the open whose 8-K was filed late). Accepted on a non-session day: the next session alone. The acceptance time comes from the filing's index page or SGML header, never from the submissions JSON (doc 79). The bars' open gaps are reported per event as a timing cross-check and never choose the window: picking the session from the price move would be selection on the outcome. The gap report is computed only inside the counted run (e) and appears first in its output, so no one sees it while the window rule could still change. |
| Signal | Reaction excess return EAR = r(name) − r(SPY) over the window, on adjusted closes. A plain market adjustment with no beta, since a beta estimate needs a long warm-up that would shorten the window and the MinBTL limit further. |
| Event filter (the grid axis) | EAR > 0 and EAR at or above the trial's percentile of the trailing event pool: every kept event whose reaction window ended in the last 63 sessions and whose name was in the point-in-time top 300 on that event's own decision date, this one included, whether or not it was entered (type 7 interpolation, as the random canary uses). The pool is point-in-time, needs no fixed return threshold, and recalibrates to the volatility regime (2020 against 2017). A pool of fewer than 100 events is skipped as `event_pool_thin`. |
| Entry | The decision taken at the close the reaction window ends on (the same close, not the next day's): a GTC limit at that decision close + 50 bps (#1815), working from the next session. The name must be in that day's point-in-time top 300. Each day's entries are funded in EAR order, largest first. |
| Hold and exit | A 20-session time stop counted from the fill session, exiting at the next open. No signal exit and no target. A name that leaves the top 300 while held keeps its stop and time stop (candidate 2's convention). A second qualifying event on a held name adds nothing. |
| Stop (mandatory, broker-resting) | Entry − 5 × ATR(20) in raw terms, the ATR read at the decision, so it includes the reaction session. A stop at or below zero is a `non_positive_stop` skip. |
| Sizing | Risk 0.5% of equity (£35 at £7,000), under the 10% position cap and a D8 volume cap of 1% of 20-day average traded value, non-binding at this size. A stop-out costs half of the £70 daily cap. |
| Universe | Point-in-time S&P 500 members (`data/bars/sp500-constituents.csv`), top 300 by 20-day dollar volume each day, Alpaca SIP bars. US large caps only (S2). No ETFs (ADR §5 item 6 still open). |
| Capital | £10,000 × 0.7 = £7,000 (the 2026-09-30 paper start; candidate 3's ruling (d)). Backtest loss cap £1,500, as every candidate. |
| Benchmark | Risk-matched buy-and-hold of the same universe: candidate 2's ruled form (f). It enters every warm, covered name, funded in dollar-volume rank order, with the same sizing, stop and costs, no time stop, and holds a top-300 dropout to its own stop. |
| Walk-forward | 16 folds, embargo 20 sessions (the time stop), DSR over the whole ledger, PBO by CSCV, 40% haircut, 1× and 2× cost passes, one-bar-delay canary, 200 random-entry runs, regime split. |
| Window and pinning | From 2016-04-05, the 64th SPY session since 2016-01-04 and the first with 63 prior sessions to fill the event pool. To 2025-09-24, the day before the 12-month locked holdout, as every candidate. 2,383 sessions, 9.47 years. Both dates are pinned constants that feed the trial hash. |
| Trial identity | The trial config carries the grid value, the sleeve spec, the window, the universe count, the pool length, the refractory window, the reaction-window rule's version and the sha256 of the committed event table. A re-fetch from EDGAR that changes any event then becomes a new trial, not a silent change to a counted one (trial hashes cover parameters, not data). |
| Coverage invariants (postmortem §2) | (i) Every one of the 745 members since 2016-01-04 resolves to a CIK verified to have filed during its membership window, or the run refuses. (ii) At least 95% of member-quarters with membership for the whole calendar quarter have a kept event, or the run refuses and lists the gaps. (iii) An event missing an acceptance time is refused and counted. (iv) The name and SPY must have a bar on every session of the reaction window, else the event skips as `reaction_window_coverage`. (v) Each name's 40-bar read window passes `windowCovered`. |
| LLM veto | Not backtested (S7). In paper the Opus judge may block an entry, judged against a no-veto shadow (S6, S7). |

### Known biases, stated before the run

- The ATR read at entry includes the reaction session, which is usually the widest bar of the quarter. Stops are wider and fewer names are holdable than the quarter-start figures below. 2020-04-01, with 166 of 300 holdable, is the nearest measured stress case.
- A limit 50 bps above the decision close, placed after a large up-move, fills most surely on names that open lower the next day. Candidate 2's proposal noted the same adverse selection for dip buying.
- Accepted time is an upper bound on release time (doc 79). A release made during session d − 1 and filed the next morning falls outside the window. The per-event gap report shows how often this happens. It does not change the window.
- The trailing pool starts in Q1 2016, so the first quarter's thresholds rest on a single earnings season.
- Market-adjusted, not beta-adjusted: a high-beta name on a strong market day can rank as a positive surprise.

## The pre-declared grid

**2 trials. Hold fixed at 20 sessions. One axis: the event-pool percentile threshold.**

| Trial | Filter | Expected entries (arithmetic, not data) |
| --- | --- | --- |
| `pead-p90` | EAR > 0 and at or above the 90th percentile of the trailing pool (top decile) | About 30 events per quarter, about 10 positions open on average |
| `pead-p80` | EAR > 0 and at or above the 80th percentile (top quintile) | About 60 events per quarter, about 19 positions open on average |

Why this axis and these values:

- **Two trials** because the limit is already used up (read-this-first item 1) and the verdict needs a pair for PBO.
- **The threshold, not the hold, is the axis** because the hold sets the single embargo for both trials (item 3). A 20/40-session hold axis would cut every interior fold to 68 sessions.
- **Decile and quintile** are the two sorts the PEAD literature uses: Bernard and Thomas sort into deciles, many later studies into quintiles, and Brandt, Kishore, Santa-Clara and Venkatachalam's price-reaction measure uses the extreme decile. Neither value was chosen from data.
- **20 sessions** is about a month, a third of the gap between releases, and is where any remaining large-cap drift would sit if it is concentrated early. It is not a value tuned on returns.
- The arithmetic in the third column: the top 300 report about 300 kept events a quarter (63 sessions). A percentile cut keeps 10% or 20% of them, and at a 20-session hold the average open count is events × 20 / 63. At the measured median notional of 4.2% of equity per position, the decile trial uses about 40% of cash on average and the quintile trial about 80%. Earnings seasons bunch the events, so the quintile trial will reach the cash gate in peak weeks, where EAR order decides what is funded.

Alternatives, not recommended: a 20/40-session hold axis at decile (embargo 40, folds cut to 68 sessions); the 2 × 2 grid (4 trials, ledger to 21 before candidate 5); a Benzinga consensus-surprise trial (doc 79 option 3, coverage unmeasured, and every added trial deepens the MinBTL breach).

## MinBTL and ledger arithmetic

`minbtl` (`server/apps/v2/evidence/overfitting.ts`) returns the largest N whose minimum backtest length, ((1 − γ) Z⁻¹(1 − 1/N) + γ Z⁻¹(1 − 1/(N e)))² / SR², fits in the window's years, with SR = 0.6. Computed with the repo's own function:

| Window | Years | Limit |
| --- | --- | --- |
| This candidate, 2016-04-05 to 2025-09-24 | 9.47 | 17 |
| From Alpaca's first session, 2016-01-04 | 9.72 | 18 |
| Candidate 2, 2016-10-11 to 2025-09-24 (check) | 8.95 | 15, as doc 66 records |
| Candidate 3, 2006-01-03 to 2025-09-24 (check) | 19.7 | 147, as doc 66 records |

Under ruling (a) of 2026-10-02 the whole-ledger count is checked against the limit at the run's own window. 17 before this run plus 2 makes 19, against a limit of 17: exceeded by 2. Candidate 5 adds at least 2 more. Only a longer window changes this materially. Alpaca SIP bars start on 2016-01-04, and doc 79 names no free survivorship-safe US bar source before that. The EODHD EOD plan bought for corporate actions (doc 66, 2026-10-07) carries delisted names' end-of-day prices, but making it a second bar source is a data project of its own, and Martineau's finding of no large-cap drift since 2006 means an earlier window adds years in which the result is already known to be negative.

## Holdability

Measured by `docs/research/81-pead-holdability-probe.mts` on 2026-12-02 against the Mac's Parquet bar store (Alpaca venue, read-only), the constituents file and the BoE GBP/USD file. On each of 38 dates (the first session of each quarter from 2016-07-01 to 2025-07-01, plus 2025-09-24), the point-in-time top 300 came from `liquidityCore`. For each name, ATR(20) and price came from `baseRead` on the 40 bars before the date, converted at the year-start fix, and `positionSizeShares` was called with £7,000 equity, no macro-day cut and no volume cap. A name counts as holdable at one whole share or more.

| Risk / stop | Min | Median | Max | 2025-09-24 |
| --- | --- | --- | --- | --- |
| 0.25% / 5 × ATR | 67 | 211 | 286 | 181 |
| **0.5% / 5 × ATR (proposed)** | **166** | **267** | **295** | **248** |
| 1% / 5 × ATR | 255 | 292 | 299 | 283 |
| 0.5% / 3 × ATR | 241 | 290 | 299 | 274 |

At 0.5% / 5 × ATR the median position is 4.2% of equity (range of the per-date medians 0.8% to 6.3%). Between 1 and 13 of the top 300 are priced above the £700 position cap on any date (13 on 2025-09-24); they are never held. All 745 members have an Alpaca series in the store. Doc 70 §6.3 found 741 of them with bars inside their membership window; the other 4 can never be held, and the CIK map still covers them.

## Build plan

Each step is its own PR, reviewed under doc 66's merge-authority ruling, with `Refs #1785`.

- **(a) This proposal.** Docs only. The grid is fixed when David's answers are recorded on #1785 and in doc 66.
- **(b) The CIK map with its coverage refusal.** A committed table of every member since 2016-01-04: ticker, CIK, membership window, source (ticker file or hand map) and the verification. The 600 that resolve through the ticker file are each checked to have filed under that CIK during the membership window, since a reused ticker resolves to today's company. The 145 are mapped by hand from SEC's entity list. The loader refuses unless all 745 resolve and verify. Tests: a reused-ticker fixture is rejected, a missing member refuses the run, share classes map to one CIK. Needs the User-Agent to fetch the two SEC files.
- **(c) The EDGAR event reader.** The User-Agent is injected from configuration and the reader refuses to start without it. Requests are rate-limited to 5 a second (SEC allows 10), with backoff on 429 and 503. It reads each CIK's submissions file and its older `filings.files` pages, keeps 8-Ks whose items include 2.02, and reads each kept filing's acceptance time from its index page or SGML header. Raw responses are cached outside git, and the derived event table is committed. About 745 submissions files and about 30,000 header fetches, roughly an hour and forty minutes at 5 a second, run once. Fixtures from doc 79's measured cases: Twitter 2022-07-22 accepted 08:00:46 (session d), Apple 2026-07-30 accepted 16:30:28 and 2017-01-31 accepted 16:31:02 (sessions d and d+1), plus a JSON acceptance time that disagrees with the header, which must be ignored. This PR also reports, without gating, the de-dup counts per member-year and the coverage of invariant (ii). These are data checks made after the grid is fixed, so they cannot move it.
- **(d) The candidate behind the Sleeve harness.** The PEAD sleeve and its benchmark, the `pead` CLI entry, the trial-config fields above, and tests: reaction-window assignment for each acceptance case, no use of any bar after the window's last close (a look-ahead test that moves a later bar and expects no change), pool percentile and thinness, share-class attachment, funding order, the time stop, the stop floor, every coverage refusal, and trial-hash stability. The idempotency is rehearsed on a throwaway copy of the ledger, as for candidates 1–3. Mutation testing on any sizing or risk code touched.
- **(e) The counted run.** Needs David's go. `npm run v2:backtest -- pead` on the Mac against the real ledger, then the ledger's `chain_head` posted on #2114 and the result recorded in doc 66 and on #1785.

## Questions for David

David's standing rule is "go with recommended" (2026-11-03). Unless he overrules, the recommended answers are applied and recorded on #1785 and in doc 66. Questions A and B are his alone.

**A. EDGAR User-Agent contact string (David only).** SEC requires a declared contact on every request, for example "Samurai research yourname@example.com". It is sent to sec.gov and nowhere else, and is held in configuration, not code. PRs (b) and (c) wait for it.

**B. Go for the counted run (David only).** After PR (d) merges. The run adds 2 trials to the ledger, which cannot be undone.

1. **MinBTL exceeded.** Recommended: **run the 2 trials and record the limit as exceeded** (19 against 17). The DSR deflates over all 19, and the expected result is FAIL, where the breach changes nothing. On a PASS, the breach is reported to David before any paper capital is discussed. Alternatives: hold PEAD until a pre-2016 survivorship-safe bar source exists, or skip PEAD and go to candidate 5.
2. **Grid.** Recommended: **2 trials, event-pool percentile 90 and 80, hold fixed at 20 sessions, embargo 20.** Alternatives: hold 20/40 at decile (embargo 40), or the 2 × 2 grid.
3. **Benchmark.** Recommended: **risk-matched buy-and-hold of the same universe** (doc 67 and candidate 2's ruling (f)). A "buy every event" arm is not built: the 200 random-entry runs already test whether these entry dates beat random ones with matched holds.
4. **Risk fraction.** Recommended: **0.5% at 5 × ATR(20)** (median 267 of 300 holdable; one stop-out is half the daily cap). Alternative: 0.25%, as candidate 3 (median 211, worst 67).
5. **Event coverage invariant.** Recommended: **refuse the run unless at least 95% of full member-quarters have a kept event**, and list the gaps. Alternative: report only.
6. **De-duplication.** Recommended: **45-day refractory window, 8-K/A excluded.** Alternative: assign each filing to a fiscal quarter from the issuer's earlier 10-Q and 10-K period ends.
7. **Event table.** Recommended: **commit the derived event table and put its sha256 in the trial config.** Alternative: rebuild from the cache at run time, which lets a re-fetch change a counted trial without a new hash.
8. **Share classes.** Recommended: **one position per CIK, on the class with the higher 20-day dollar volume.**
9. **Overlap with candidate 2.** Recommended: **report the daily-return correlation against candidate 2's selected trial (trial 13 on the Mac ledger, RSI 10) only if this candidate passes.**

## Kill line

- **Before the run:** the CIK map does not resolve and verify all 745 members, or invariant (ii) is below 95% → STOP and report to David. Under S5 a paid feed is then considered, EODHD's £19.99 Corporate Events add-on first.
- **The run:** as every candidate (doc 67 Step 1b). It passes only if, at 1× cost, it beats its risk-matched buy-and-hold after the 40% haircut with DSR ≥ 0.95 over every counted trial and PBO ≤ 0.10. It must also survive the one-bar delay, beat the 95th percentile of the 200 random-entry runs, and beat the benchmark with any one regime removed, and the 2× cost pass must not flip the sign. Anything else is a FAIL, recorded in doc 66 and on #1785, and candidate 5 follows under S4.
- **On a PASS:** the MinBTL breach goes to David first (question 1). Then the LLM veto runs in paper against its no-veto shadow (S6, S7), with paper capital decided as for candidate 2 (ruling 12 of 2026-10-02), since the 70% funds the signals sleeve.
