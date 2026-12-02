import type { MarketData, SleeveSizing } from '../../../contracts/index.js';
import type { Clock, Logger } from '../../shared/index.js';
import { openSharedStore, type StoreHandle, toStoredTimestamp } from '../../shared/store/index.js';
import { type Arm2BacktestDeps, arm2BacktestSleeve } from './arm2-backtest.js';
import { simulateBacktest } from './backtest.js';
import { type BacktestVerdict, backtestVerdict } from './backtest-verdict.js';
import { CALENDAR_REFERENCE } from './data/index.js';
import { settledTradesBefore, unsettledClosesBefore } from './lesson-buckets.js';
import {
  ARM2_SLEEVE_ID,
  DEBATE_RETUNE_RUN_READY,
  DEBATE_SLEEVE_ID,
  debateRetuneGrid,
  isSet,
  type Parameter,
  type RetunePoint,
  retuneBookPinDigest,
} from './signal/index.js';
import { type TrialConfig, TrialLedger, trialHash } from './trial-ledger.js';

export const DEBATE_RETUNE_CANDIDATE_ID = 'debate-retune';
export const DEBATE_RETUNE_COUNTED_BOOK_ID = `${DEBATE_SLEEVE_ID}/primary`;
// G11 ruling 2 (#1717): every further 25 closed debate trades
const RETUNE_CADENCE_TRADES = 25;
// David 2026-12-02 (#1750 Q1): arm 2's no-LLM backtest window, ending the day before the locked
// holdout. Start capital, loss cap and folds are the vol-target trial's on the same arm
export const DEBATE_RETUNE_WINDOW: RetuneWindow = { from: '2016-01-04', to: '2025-09-24' };
const RETUNE_START_CAPITAL_GBP = 10_000;
const RETUNE_LOSS_CAP_GBP = 1_500;
const RETUNE_FOLDS = 16;

export interface RetuneWindow {
  readonly from: string;
  readonly to: string;
}

export interface RetuneTrigger {
  readonly settledTrades: number;
  readonly band: number;
}

export interface RetunePointResult {
  readonly sleeveId: string;
  readonly parameter: RetunePoint['parameter'];
  readonly value: number;
  readonly sharpe: number;
  readonly maxDrawdown: number;
  readonly settledTrades: number | null;
}

interface RetuneSelection {
  readonly results: readonly RetunePointResult[];
  readonly selected: RetunePoint;
  readonly config: TrialConfig;
  readonly benchmarkSharpe: number;
  readonly verdict: BacktestVerdict;
}

export interface RetuneBookSpec {
  readonly sleeveId: string;
  readonly variant: 'retune';
  readonly instantiated: false;
  readonly trial: number;
  readonly configHash: string;
  readonly sizing: SleeveSizing;
  readonly pinDigest: string;
}

export interface RetuneRunRow {
  readonly band: number;
  readonly as_of: string;
  readonly settled_trades: number;
  readonly grid: string;
  readonly selected: string;
  readonly counted_trial: number;
  readonly recorded_at: string;
}

export interface RetuneBacktest {
  readonly arms: Arm2BacktestDeps;
  readonly market: MarketData;
  readonly halfSpreadBps: (instrument: string) => number;
  readonly logger: Logger;
  readonly window?: RetuneWindow | undefined;
  readonly grid?: readonly RetunePoint[] | undefined;
}

export interface RetuneRunDeps {
  readonly paper: StoreHandle;
  readonly research: StoreHandle;
  readonly ledger: TrialLedger;
  readonly clock: Clock;
  readonly backtest: RetuneBacktest;
}

export type RetuneRunReport =
  | (RetuneTrigger & {
      readonly status: 'not_due';
      readonly asOf: string;
      readonly latest: RetuneRunRow | undefined;
    })
  | (RetuneTrigger & {
      readonly status: 'ran';
      readonly asOf: string;
      readonly results: readonly RetunePointResult[];
      readonly selected: RetunePoint;
      readonly benchmarkSharpe: number;
      readonly newTrial: boolean;
      readonly book: RetuneBookSpec;
    });

export function assertDebateRetuneRunReady(parameter: Parameter<boolean>): void {
  if (isSet(parameter) && parameter.value === true) return;
  throw new Error(
    `debate retune: ${parameter.name} is unset (${parameter.ticket}); no retune trial is recorded until it is set`,
  );
}

// An outcome row is dated by its close, so a close still waiting on bars would later land before
// this as_of and move the band a stored run was triggered at (postmortem §2)
export function retuneTrigger(
  paper: StoreHandle,
  asOf: string,
  bookId: string = DEBATE_RETUNE_COUNTED_BOOK_ID,
): RetuneTrigger {
  const unsettled = unsettledClosesBefore(paper, asOf, bookId, bookId);
  if (unsettled > 0) {
    throw new Error(
      `debate retune: ${unsettled} close(s) of ${bookId} before as_of ${asOf} have no settled outcome yet; rerun after the outcome ledger settles them`,
    );
  }
  const settledTrades = settledTradesBefore(paper, asOf, bookId);
  return { settledTrades, band: Math.floor(settledTrades / RETUNE_CADENCE_TRADES) };
}

function latestRetuneRun(research: StoreHandle): RetuneRunRow | undefined {
  return research.prepare('SELECT * FROM v2_retune_runs ORDER BY band DESC LIMIT 1').get() as
    | RetuneRunRow
    | undefined;
}

export function retuneDue(research: StoreHandle, band: number): boolean {
  return band > 0 && (latestRetuneRun(research)?.band ?? 0) < band;
}

function embargoOf(grid: readonly RetunePoint[]): number {
  return Math.max(...grid.map((point) => point.sizing.timeStopTradingDays));
}

function retuneTrials(run: RetuneBacktest, grid: readonly RetunePoint[]) {
  return grid.map((point) => ({
    config: { retune: { parameter: point.parameter, value: point.value } },
    sleeve: arm2BacktestSleeve(run.arms, point.sleeveId, point.sizing),
  }));
}

function withinHoldoutBound(window: RetuneWindow): RetuneWindow {
  if (window.to > DEBATE_RETUNE_WINDOW.to) {
    throw new Error(
      `debate retune: window ends ${window.to}, inside the locked holdout after ${DEBATE_RETUNE_WINDOW.to}`,
    );
  }
  return window;
}

// G11 ruling 5: every grid point is simulated against a scratch ledger, so only the one the caller
// records counts. The verdict deflates by the real ledger's count plus that one
async function rankRetunes(
  run: RetuneBacktest,
  trialsCounted: number,
  clock: Clock,
): Promise<RetuneSelection> {
  const grid = run.grid ?? debateRetuneGrid();
  const window = withinHoldoutBound(run.window ?? DEBATE_RETUNE_WINDOW);
  const embargo = embargoOf(grid);
  const scratch = openSharedStore(':memory:');
  try {
    const simulation = await simulateBacktest({
      candidate: DEBATE_RETUNE_CANDIDATE_ID,
      trials: retuneTrials(run, grid),
      benchmark: {
        config: { benchmark: ARM2_SLEEVE_ID },
        sleeve: arm2BacktestSleeve(run.arms, ARM2_SLEEVE_ID),
      },
      from: window.from,
      to: window.to,
      startCapitalGbp: RETUNE_START_CAPITAL_GBP,
      lossCapGbp: RETUNE_LOSS_CAP_GBP,
      market: run.market,
      halfSpreadBps: run.halfSpreadBps,
      ledger: new TrialLedger(scratch, clock, { entries: [] }),
      logger: run.logger,
      folds: RETUNE_FOLDS,
      embargo,
      calendarReference: CALENDAR_REFERENCE,
      cfdCatalogues: run.arms.cfdCatalogues,
    });
    const verdict = backtestVerdict({
      dates: simulation.dates,
      trials: simulation.trials,
      benchmark: simulation.benchmark,
      trialsCounted,
      lossCapGbp: RETUNE_LOSS_CAP_GBP * simulation.trialsShare,
      folds: RETUNE_FOLDS,
      embargo,
    });
    const index = simulation.trials.findIndex((trial) => trial.trial === verdict.selectedTrial);
    return {
      results: grid.map((point, at) => pointResult(point, verdict, at)),
      selected: grid[index] as RetunePoint,
      config: simulation.configs[index] as TrialConfig,
      benchmarkSharpe: verdict.benchmarkSharpe,
      verdict,
    };
  } finally {
    scratch.close();
  }
}

function pointResult(point: RetunePoint, verdict: BacktestVerdict, at: number): RetunePointResult {
  const result = verdict.trials[at] as BacktestVerdict['trials'][number];
  return {
    sleeveId: point.sleeveId,
    parameter: point.parameter,
    value: point.value,
    sharpe: result.sharpe,
    maxDrawdown: result.maxDrawdown,
    settledTrades: result.settledTrades,
  };
}

function retuneBookSpec(sizing: SleeveSizing, trial: number, configHash: string): RetuneBookSpec {
  return {
    sleeveId: DEBATE_SLEEVE_ID,
    variant: 'retune',
    instantiated: false,
    trial,
    configHash,
    sizing,
    pinDigest: retuneBookPinDigest(sizing),
  };
}

function recordRun(
  deps: RetuneRunDeps,
  asOf: string,
  trigger: RetuneTrigger,
  selection: RetuneSelection,
): number {
  return deps.research
    .transaction(() => {
      const trial = deps.ledger.record(DEBATE_RETUNE_CANDIDATE_ID, selection.config);
      deps.research
        .prepare(
          `INSERT INTO v2_retune_runs (band, as_of, settled_trades, grid, selected, counted_trial,
            recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          trigger.band,
          asOf,
          trigger.settledTrades,
          JSON.stringify(selection.results),
          selection.selected.sleeveId,
          trial,
          toStoredTimestamp(deps.clock.now()),
        );
      return trial;
    })
    .immediate();
}

// David 2026-12-02 (#1750 Q1/Q2): the top-ranked retune is one counted trial in the research
// ledger under its own candidate name, whether or not it beats the current values
export async function runDebateRetune(
  deps: RetuneRunDeps,
  asOf: string,
  today: string,
  runReady: Parameter<boolean> = DEBATE_RETUNE_RUN_READY,
): Promise<RetuneRunReport> {
  assertDebateRetuneRunReady(runReady);
  if (asOf > today) throw new Error(`debate retune: as_of ${asOf} is after today ${today}`);
  const trigger = retuneTrigger(deps.paper, asOf);
  if (!retuneDue(deps.research, trigger.band)) {
    return { status: 'not_due', asOf, ...trigger, latest: latestRetuneRun(deps.research) };
  }
  const selection = await rankRetunes(deps.backtest, deps.ledger.count() + 1, deps.clock);
  const before = deps.ledger.count();
  const trial = recordRun(deps, asOf, trigger, selection);
  const hash = trialHash(DEBATE_RETUNE_CANDIDATE_ID, selection.config);
  return {
    status: 'ran',
    asOf,
    ...trigger,
    results: selection.results,
    selected: selection.selected,
    benchmarkSharpe: selection.benchmarkSharpe,
    newTrial: deps.ledger.count() > before,
    book: retuneBookSpec(selection.selected.sizing, trial, hash),
  };
}
