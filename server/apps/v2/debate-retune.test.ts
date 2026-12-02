import { describe, expect, it } from 'vitest';
import type { BarSeries, DailyBar } from '../../shared/index.js';
import { SimulatedClock } from '../../shared/index.js';
import type { StoreHandle } from '../../shared/store/index.js';
import { migratedMemoryStore } from '../../shared/store/migrated-template.js';
import { BarsMarketData, parseBoeGbpUsdCsv } from './data/index.js';
import {
  assertDebateRetuneRunReady,
  DEBATE_RETUNE_CANDIDATE_ID,
  DEBATE_RETUNE_COUNTED_BOOK_ID,
  DEBATE_RETUNE_WINDOW,
  type RetuneRunDeps,
  retuneDue,
  retuneTrigger,
  runDebateRetune,
} from './debate-retune.js';
import {
  CFD_SLEEVE_IDS,
  DEBATE_RETUNE_RUN_READY,
  DEBATE_RETUNE_STEPS,
  DEBATE_SLEEVE_SPEC,
  debateRetuneGrid,
  retuneBookPinDigest,
} from './signal/index.js';
import { UNSET } from './signal/parameters.js';
import { TrialLedger, trialHash } from './trial-ledger.js';

const RUN_READY = { name: 'DEBATE_RETUNE_RUN_READY', ticket: '#1750', value: true };
const CLOCK = new SimulatedClock(new Date('2026-12-02T00:00:00.000Z'));
const OTHER_BOOK = 'debate/lessons';

function paperStore(): StoreHandle {
  const db = migratedMemoryStore();
  for (const [book, variant] of [
    [DEBATE_RETUNE_COUNTED_BOOK_ID, 'primary'],
    [OTHER_BOOK, 'lessons'],
  ]) {
    db.prepare(
      `INSERT INTO v2_books (book_id, sleeve_id, variant, start_capital_gbp, cash_gbp, created_at)
        VALUES (?, 'debate', ?, 1000, 1000, 't')`,
    ).run(book, variant);
  }
  return db;
}

let next = 0;

function settle(db: StoreHandle, settled: string, book = DEBATE_RETUNE_COUNTED_BOOK_ID): string {
  next += 1;
  const id = `d-${next}`;
  db.prepare(
    `INSERT INTO v2_decisions (decision_id, book_id, trading_date, instrument, venue, inputs_hash,
        direction, confidence, action, reason, size_shares, stop_price, payload, recorded_at)
      VALUES (?, ?, '2026-10-01', 'AAPL', 'alpaca', 'h', 'long', 0.75, 'enter', 'r', 1, 90, '{}',
        't')`,
  ).run(id, book);
  exit(db, id, `${id}-out`, settled, book);
  return id;
}

function exit(db: StoreHandle, id: string, orderId: string, settled: string, book: string): void {
  db.prepare(
    `INSERT INTO v2_decision_outcomes (decision_id, book_id, sleeve_id, instrument, venue,
        direction, decision_date, entry_client_order_id, exit_client_order_id, exit_leg,
        exit_reason, entry_date, exit_date, holding_days, entry_qty, exit_qty, entry_price_gbp,
        exit_price_gbp, fees_gbp, carry_gbp, realised_pnl_gbp, trade_return, benchmark_symbol,
        benchmark_return, excess_return, settled_at, schema_version)
      VALUES (?, ?, 'debate', 'AAPL', 'alpaca', 'long', '2026-10-01', ?, ?, 'exit', 'time_stop',
        '2026-10-02', ?, 5, 1, 1, 100, 100, 0, 0, 0, 0, 'SPY', 0, 0, ?, 1)`,
  ).run(id, book, `${id}-in`, orderId, settled, settled);
}

function unsettledClose(db: StoreHandle, date: string): void {
  db.prepare(
    `INSERT INTO v2_orders (client_order_id, decision_id, book_id, trading_date, instrument, venue,
        leg, side, dry_run, outcome, payload, recorded_at)
      VALUES ('open-close', NULL, ?, ?, 'AAPL', 'alpaca', 'stop', 'sell', 0, 'filled', '{}', 't')`,
  ).run(DEBATE_RETUNE_COUNTED_BOOK_ID, date);
  db.prepare(
    `INSERT INTO v2_fills (fill_id, client_order_id, book_id, trading_date, instrument, venue, leg,
        side, qty, price_gbp, fee_gbp, recorded_at, fill_date, broker_mode)
      VALUES ('open-close-f', 'open-close', ?, ?, 'AAPL', 'alpaca', 'stop', 'sell', 1, 100, 0, 't',
        ?, 'paper')`,
  ).run(DEBATE_RETUNE_COUNTED_BOOK_ID, date, date);
}

function settleMany(db: StoreHandle, count: number, settled = '2026-11-20'): void {
  for (let index = 0; index < count; index += 1) settle(db, settled);
}

describe('debateRetuneGrid (#1750 Q1)', () => {
  it('steps each declared debate value once either side, one parameter at a time', () => {
    const base = DEBATE_SLEEVE_SPEC.sizing;
    const grid = debateRetuneGrid();
    expect(grid.map(({ parameter, value }) => [parameter, value])).toEqual([
      ['stopAtrMultiple', 1.5],
      ['stopAtrMultiple', 2.5],
      ['targetAtrMultiple', 2],
      ['targetAtrMultiple', 4],
      ['timeStopTradingDays', 5],
      ['timeStopTradingDays', 15],
      ['riskFraction', 0.004],
      ['riskFraction', 0.006],
    ]);
    for (const point of grid) {
      expect(point.sizing).toEqual({ ...base, [point.parameter]: point.value });
      expect(Math.abs(point.value - base[point.parameter])).toBeCloseTo(
        DEBATE_RETUNE_STEPS[point.parameter],
        12,
      );
    }
    expect(new Set(grid.map(({ sleeveId }) => sleeveId)).size).toBe(grid.length);
  });

  it('routes every retune sleeve to CFDs as arm 2 is, so a short is not refused only in the grid', () => {
    expect(CFD_SLEEVE_IDS).toEqual(
      expect.arrayContaining(['arm2', ...debateRetuneGrid().map(({ sleeveId }) => sleeveId)]),
    );
  });

  it('gives each retuned book its own pin digest, so its G1 count starts from zero', () => {
    const [down, up] = debateRetuneGrid();
    expect(retuneBookPinDigest(DEBATE_SLEEVE_SPEC.sizing)).toHaveLength(16);
    expect(retuneBookPinDigest(down?.sizing ?? DEBATE_SLEEVE_SPEC.sizing)).not.toBe(
      retuneBookPinDigest(up?.sizing ?? DEBATE_SLEEVE_SPEC.sizing),
    );
  });
});

describe('assertDebateRetuneRunReady', () => {
  it('refuses while the lock is unset or false, and passes once it is true', () => {
    expect(DEBATE_RETUNE_RUN_READY.value).toBe(UNSET);
    expect(() => assertDebateRetuneRunReady(DEBATE_RETUNE_RUN_READY)).toThrow(
      /DEBATE_RETUNE_RUN_READY is unset \(#1750\)/,
    );
    expect(() => assertDebateRetuneRunReady({ ...RUN_READY, value: false })).toThrow(/unset/);
    expect(() => assertDebateRetuneRunReady(RUN_READY)).not.toThrow();
  });
});

describe('retuneTrigger', () => {
  it('counts one trade per decision of the primary book settled strictly before as_of', () => {
    const db = paperStore();
    settleMany(db, 24);
    const split = settle(db, '2026-11-20');
    exit(db, split, `${split}-out-2`, '2026-11-21', DEBATE_RETUNE_COUNTED_BOOK_ID);
    settle(db, '2026-11-20', OTHER_BOOK);
    settle(db, '2026-11-25');
    expect(retuneTrigger(db, '2026-11-21')).toEqual({ settledTrades: 24, band: 0 });
    expect(retuneTrigger(db, '2026-11-22')).toEqual({ settledTrades: 25, band: 1 });
    expect(retuneTrigger(db, '2026-11-26')).toEqual({ settledTrades: 26, band: 1 });
  });

  it('refuses while a close before as_of has no settled outcome (postmortem §2)', () => {
    const db = paperStore();
    settleMany(db, 25);
    unsettledClose(db, '2026-11-24');
    expect(retuneTrigger(db, '2026-11-24').band).toBe(1);
    expect(() => retuneTrigger(db, '2026-11-25')).toThrow(
      /1 close\(s\) of debate\/primary before as_of 2026-11-25 have no settled outcome yet/,
    );
  });
});

describe('retuneDue', () => {
  it('is due at a band above every stored run, and never at band 0', () => {
    const research = migratedMemoryStore();
    const ledger = new TrialLedger(research, CLOCK, { entries: [] });
    expect(retuneDue(research, 0)).toBe(false);
    expect(retuneDue(research, 1)).toBe(true);
    const trial = ledger.record(DEBATE_RETUNE_CANDIDATE_ID, { x: 1 });
    research
      .prepare(
        `INSERT INTO v2_retune_runs (band, as_of, settled_trades, grid, selected, counted_trial,
          recorded_at) VALUES (2, '2026-12-01', 50, '[]', 's', ?, 't')`,
      )
      .run(trial);
    expect(retuneDue(research, 1)).toBe(false);
    expect(retuneDue(research, 2)).toBe(false);
    expect(retuneDue(research, 3)).toBe(true);
  });
});

function weekdays(from: string, count: number): string[] {
  const dates: string[] = [];
  for (let ms = Date.parse(`${from}T00:00:00.000Z`); dates.length < count; ms += 86_400_000) {
    const day = new Date(ms).getUTCDay();
    if (day !== 0 && day !== 6) dates.push(new Date(ms).toISOString().slice(0, 10));
  }
  return dates;
}

const DATES = weekdays('2021-01-01', 620);
const SYMBOLS = ['AAA', 'BBB'];

function swinging(symbol: string, drift: number): BarSeries {
  const bars: DailyBar[] = DATES.map((date, index) => {
    const close = 20 * (1 + drift) ** index * (index % 2 === 0 ? 1.012 : 0.988);
    return {
      date,
      open: close,
      high: close * 1.01,
      low: close * 0.99,
      close,
      volume: 2_000_000,
      rawClose: close,
    };
  });
  return { symbol, bars };
}

function fixtureBacktest() {
  const bySymbol = new Map<string, BarSeries>([
    ['SPY', swinging('SPY', 0.0003)],
    ...SYMBOLS.map((symbol, index): [string, BarSeries] => [
      symbol,
      swinging(symbol, 0.001 * (index + 1)),
    ]),
  ]);
  const bars = { load: (symbol: string) => bySymbol.get(symbol) };
  const market = new BarsMarketData(
    bars,
    parseBoeGbpUsdCsv('DATE,XUDLUSS\n31 Dec 2020,1.36\n31 Dec 2021,1.35\n30 Dec 2022,1.21\n'),
  );
  return {
    arms: { bars, constituents: () => SYMBOLS },
    market,
    halfSpreadBps: () => 5,
    logger: { log: () => undefined },
    window: { from: DATES[220] as string, to: DATES.at(-1) as string },
    grid: debateRetuneGrid().filter(({ parameter }) => parameter === 'stopAtrMultiple'),
  };
}

function runDeps(paper: StoreHandle): RetuneRunDeps & { ledger: TrialLedger } {
  const research = migratedMemoryStore();
  const ledger = new TrialLedger(research, CLOCK, { entries: [] });
  ledger.record('earlier-candidate', { seed: 1 });
  return { paper, research, ledger, clock: CLOCK, backtest: fixtureBacktest() };
}

describe('runDebateRetune', () => {
  it('records nothing and reads nothing while the run lock is unset', async () => {
    const paper = paperStore();
    settleMany(paper, 25);
    const deps = runDeps(paper);
    paper.close();
    await expect(
      runDebateRetune(deps, '2026-11-21', '2026-12-02', DEBATE_RETUNE_RUN_READY),
    ).rejects.toThrow(/DEBATE_RETUNE_RUN_READY is unset/);
    expect(deps.ledger.count()).toBe(1);
  });

  it('is not due below 25 settled trades and runs no backtest', async () => {
    const paper = paperStore();
    settleMany(paper, 24);
    const deps = runDeps(paper);
    const report = await runDebateRetune(
      { ...deps, backtest: { ...deps.backtest, market: undefined as never } },
      '2026-11-21',
      '2026-12-02',
      RUN_READY,
    );
    expect(report).toMatchObject({ status: 'not_due', settledTrades: 24, band: 0 });
    expect(deps.ledger.count()).toBe(1);
  });

  it('refuses an as_of after today', async () => {
    const deps = runDeps(paperStore());
    await expect(runDebateRetune(deps, '2026-12-03', '2026-12-02', RUN_READY)).rejects.toThrow(
      /as_of 2026-12-03 is after today 2026-12-02/,
    );
  });

  it('#1750: ranks the grid on arm 2, counts only the top retune, and is idempotent per band', {
    timeout: 30_000,
  }, async () => {
    const paper = paperStore();
    settleMany(paper, 25);
    const deps = runDeps(paper);
    const report = await runDebateRetune(deps, '2026-11-21', '2026-12-02', RUN_READY);
    if (report.status !== 'ran') throw new Error(`expected a run, got ${report.status}`);
    expect(report).toMatchObject({ settledTrades: 25, band: 1, newTrial: true });
    expect(report.results.map(({ sleeveId }) => sleeveId)).toEqual([
      'arm2-retune-stopAtrMultiple-down',
      'arm2-retune-stopAtrMultiple-up',
    ]);
    const [down, up] = report.results;
    expect(down?.sharpe).not.toBe(up?.sharpe);
    const best = Math.max(...report.results.map(({ sharpe }) => sharpe));
    expect(report.results.find(({ sharpe }) => sharpe === best)?.sleeveId).toBe(
      report.selected.sleeveId,
    );
    expect(deps.ledger.count()).toBe(2);
    const [, counted] = deps.ledger.list();
    expect(counted).toMatchObject({ trial: 2, candidate: DEBATE_RETUNE_CANDIDATE_ID });
    const stored = deps.research.prepare('SELECT config FROM v2_trials WHERE trial = 2').get() as {
      config: string;
    };
    const config = JSON.parse(stored.config);
    expect(config).toMatchObject({
      retune: { parameter: 'stopAtrMultiple', value: report.selected.value },
      spec: { validation: 'backtest', sizing: report.selected.sizing },
      run: {
        from: DATES[220],
        to: DATES.at(-1),
        folds: 16,
        embargo: 10,
        startCapitalGbp: 10_000,
        lossCapGbp: 1_500,
        benchmark: { id: 'arm2', config: { benchmark: 'arm2' } },
      },
    });
    expect(trialHash(DEBATE_RETUNE_CANDIDATE_ID, config)).toBe(counted?.config_hash);
    expect(report.book).toEqual({
      sleeveId: 'debate',
      variant: 'retune',
      instantiated: false,
      trial: 2,
      configHash: counted?.config_hash,
      sizing: report.selected.sizing,
      pinDigest: retuneBookPinDigest(report.selected.sizing),
    });
    const run = deps.research.prepare('SELECT * FROM v2_retune_runs').all() as {
      band: number;
      grid: string;
      selected: string;
      counted_trial: number;
    }[];
    expect(run).toHaveLength(1);
    expect(run[0]).toMatchObject({ band: 1, selected: report.selected.sleeveId, counted_trial: 2 });
    expect(JSON.parse(run[0]?.grid ?? '[]')).toEqual(report.results);

    const again = await runDebateRetune(deps, '2026-11-22', '2026-12-02', RUN_READY);
    expect(again).toMatchObject({ status: 'not_due', band: 1, latest: { band: 1 } });
    expect(deps.ledger.count()).toBe(2);
  });

  it('refuses a window reaching into the locked holdout and records nothing', async () => {
    const paper = paperStore();
    settleMany(paper, 25);
    const deps = runDeps(paper);
    const backtest = { ...deps.backtest, window: { from: '2016-01-04', to: '2025-09-25' } };
    await expect(
      runDebateRetune({ ...deps, backtest }, '2026-11-21', '2026-12-02', RUN_READY),
    ).rejects.toThrow(/window ends 2025-09-25, inside the locked holdout after 2025-09-24/);
    expect(deps.ledger.count()).toBe(1);
  });

  it('defaults to arm 2 walk-forward over 2016-01-04 to the day before the locked holdout', () => {
    expect(DEBATE_RETUNE_WINDOW).toEqual({ from: '2016-01-04', to: '2025-09-24' });
  });
});
