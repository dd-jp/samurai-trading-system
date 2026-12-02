import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  OrderSide,
  Sleeve,
  SleeveContext,
  SleeveSpec,
  Venue,
} from '../../../contracts/index.js';
import { ParquetBarStore } from '../../providers/bar-store/index.js';
import type { DailyBar, LogEntry, Logger } from '../../shared/index.js';
import { SimulatedClock } from '../../shared/index.js';
import type { StoreHandle } from '../../shared/store/index.js';
import { openSharedStore } from '../../shared/store/index.js';
import { migratedMemoryStore } from '../../shared/store/migrated-template.js';
import type { CommandRunner } from './backup.js';
import { type BarRefresh, NO_BAR_REFRESH } from './bar-refresh.js';
import { inSequence } from './bar-refresh-core.js';
import { cfdCatalogueRefreshFor } from './cfd-catalogue-refresh.js';
import type { CycleReport } from './cycle.js';
import { pushDailySummary } from './daily-summary.js';
import {
  BarsMarketData,
  CfdCatalogue,
  NO_NEWS,
  ParquetBarsSource,
  parseBoeGbpUsdCsv,
  type VenueSessionGate,
} from './data/index.js';
import type { AlpacaBrokerClient, AlpacaOrder } from './execution/alpaca/alpaca-client.js';
import { writeKeepAliveState } from './execution/saxo/saxo-keepalive-state.js';
import { writeTokenFile } from './execution/saxo/saxo-token-file.js';
import {
  barsSourceFor,
  composeV2Root,
  DEFAULT_HALF_SPREAD_BPS,
  type DecisionSleeveInputs,
  decisionSleeves,
  dividendFeedFor,
  exitCodeFor,
  halfSpreadLookup,
  llmKeysPresent,
  logFaultFreeWeeks,
  logNewRefusals,
  main,
  newsWiringFor,
  nousOptionsFrom,
  parseCliArgs,
  rootOptionsFor,
  runAfterPinCheck,
  runOnce,
  splitFeedFor,
  V2_STORE_PATH,
  type V2RootOptions,
  venueOf,
  withoutRefusedLse,
} from './index.js';
import { providerAuthFaults } from './provider-auth-faults.js';
import { CapitalConfigStore } from './risk/index.js';
import { RunLease } from './run-lease.js';
import type { ModelPin } from './signal/index.js';
import {
  ARM2_UK_POOL_SLEEVE_ID,
  BULLISH_SCRIPT,
  CFD_SLEEVE_IDS,
  isLseInstrument,
  ScriptedTransport,
  VOL_TARGET_TRIAL_SLEEVE_ID,
} from './signal/index.js';
import { LSE_LIQUIDITY_SCREEN } from './signal/parameters.js';

const liveTokenFile = vi.hoisted(() => ({ path: undefined as string | undefined }));

vi.mock('./execution/saxo/saxo-token-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./execution/saxo/saxo-token-file.js')>();
  return {
    ...actual,
    tokenFilePath: (environment: Parameters<typeof actual.tokenFilePath>[0]) =>
      environment === 'live' && liveTokenFile.path !== undefined
        ? liveTokenFile.path
        : actual.tokenFilePath(environment),
  };
});

interface Fixtures {
  directory: string;
  barStoreRoot: string;
  constituentsPath: string;
  fxPath: string;
  spreadsPath: string;
}

async function writeFixtures(
  saxoSymbols: readonly string[] = [],
  usSymbols: readonly string[] = [],
): Promise<Fixtures> {
  const directory = mkdtempSync(join(tmpdir(), 'v2-root-'));
  const bars: DailyBar[] = [];
  const origin = Date.UTC(2026, 0, 1);
  for (let i = 0; i <= 260; i += 1) {
    const close = 20 * (1 + 0.001 * i);
    const date = new Date(origin + i * 86_400_000).toISOString().slice(0, 10);
    bars.push({
      date,
      open: close,
      high: close * 1.01,
      low: close * 0.99,
      close,
      volume: 1_000_000,
      rawClose: close,
    });
  }
  const barStoreRoot = join(directory, 'parquet');
  const store = await ParquetBarStore.open(barStoreRoot);
  await store.write('alpaca', [
    { symbol: 'UP', bars },
    { symbol: 'SPY', bars },
    ...usSymbols.map((symbol) => ({ symbol, bars })),
  ]);
  if (saxoSymbols.length > 0) {
    await store.write(
      'saxo',
      saxoSymbols.map((symbol) => ({ symbol, bars })),
    );
  }
  store.close();
  const constituentsPath = join(directory, 'constituents.csv');
  writeFileSync(
    constituentsPath,
    `date,tickers\n2016-01-04,"${['UP', 'MISSING', ...usSymbols].join(',')}"\n`,
  );
  const fxPath = join(directory, 'fx.csv');
  writeFileSync(fxPath, 'DATE,XUDLUSS\n31 Dec 2025,1.25\n02 Jan 2026,1.26\n');
  const spreadsPath = join(directory, 'spreads.csv');
  writeFileSync(
    spreadsPath,
    'symbol,sessions,median_half_spread_bps\n UP ,10,0\nBAD,1,abc\nNEG,1,-1\n',
  );
  return { directory, barStoreRoot, constituentsPath, fxPath, spreadsPath };
}

const LAST_CLOSE = 20 * (1 + 0.001 * 259);
const ENTRY_BAR_OPEN = 20 * (1 + 0.001 * 260);
const ENTRY_DATE = new Date(Date.UTC(2026, 0, 1) + 260 * 86_400_000).toISOString().slice(0, 10);
const NEXT_DATE = new Date(Date.UTC(2026, 0, 1) + 261 * 86_400_000).toISOString().slice(0, 10);
const NEXT_WEEKDAY = '2026-09-21';

// The fixture bars run every calendar day, and NEXT_DATE is a Saturday
const OPEN_EVERY_DAY: VenueSessionGate = {
  entrySitOut: () => undefined,
  timeStopPausedVenues: () => [],
};

function seededStore(path: string): StoreHandle {
  const db = migratedMemoryStore();
  new CapitalConfigStore(db, new SimulatedClock(new Date('2026-01-01T00:00:00.000Z'))).setYear(
    2026,
    1_000,
    1_500,
  );
  writeFileSync(path, db.serialize());
  db.close();
  return openSharedStore(path);
}

function count(root: { db: { prepare: (sql: string) => { get: () => unknown } } }, table: string) {
  return (root.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function scriptedFactory(transports: ScriptedTransport[]) {
  return (pin: ModelPin) => {
    const transport = new ScriptedTransport(pin, BULLISH_SCRIPT);
    transports.push(transport);
    return transport;
  };
}

// A filled bracket as measured in #2086: the take-profit rests `new` on the open listing and the stop
// stays `held`, which only the order history returns
function fakeAlpacaClient(clock: SimulatedClock): AlpacaBrokerClient & { orders: AlpacaOrder[] } {
  const orders: AlpacaOrder[] = [];
  const filled = (order: AlpacaOrder): AlpacaOrder => ({
    ...order,
    status: 'filled',
    filled_qty: order.qty,
    filled_avg_price: order.limit_price ?? '0',
    filled_at: clock.now().toISOString(),
    legs: (order.legs ?? []).map((leg) => ({
      ...leg,
      status: leg.type === 'stop' ? 'held' : 'new',
    })),
  });
  const takeProfits = (order: AlpacaOrder): AlpacaOrder[] =>
    (filled(order).legs ?? [])
      .filter((leg) => leg.type === 'limit')
      .map((leg) => ({
        ...leg,
        client_order_id: leg.client_order_id ?? leg.id,
        symbol: order.symbol,
        side: leg.side ?? order.side,
        qty: leg.qty ?? order.qty,
        order_class: 'bracket',
      }));
  return {
    orders,
    submitOrder: vi.fn((request) => {
      const id = `alp-${orders.length + 1}`;
      const leg = (suffix: string, type: 'limit' | 'stop') => ({
        id: `${id}-${suffix}`,
        client_order_id: `${id}-${suffix}-uuid`,
        side: request.side === 'buy' ? ('sell' as const) : ('buy' as const),
        qty: request.qty,
        type,
        status: 'held',
        filled_qty: '0',
        filled_avg_price: null,
        filled_at: null,
      });
      const order: AlpacaOrder = {
        id,
        client_order_id: request.client_order_id,
        symbol: request.symbol,
        side: request.side,
        qty: request.qty,
        order_class: 'bracket',
        status: 'accepted',
        filled_qty: '0',
        filled_avg_price: null,
        filled_at: null,
        limit_price: request.limit_price,
        legs: [
          { ...leg('tp', 'limit'), limit_price: request.take_profit.limit_price },
          { ...leg('sl', 'stop'), stop_price: request.stop_loss.stop_price },
        ],
      };
      orders.push(order);
      return Promise.resolve(order);
    }),
    getOrder: vi.fn((id: string) => {
      const order = orders.find((candidate) => candidate.id === id);
      return order === undefined
        ? Promise.reject(new Error(`no order ${id}`))
        : Promise.resolve(filled(order));
    }),
    getOrderByClientOrderId: vi.fn((clientOrderId: string) => {
      const order = orders.find((candidate) => candidate.client_order_id === clientOrderId);
      return Promise.resolve(order === undefined ? null : filled(order));
    }),
    submitMarketOrder: vi.fn().mockRejectedValue(new Error('unused')),
    submitOcoOrder: vi.fn().mockRejectedValue(new Error('unused')),
    cancelOrder: vi.fn().mockResolvedValue(undefined),
    listOpenOrders: vi.fn(() => Promise.resolve(orders.flatMap(takeProfits))),
    listOrderHistory: vi.fn((symbols: readonly string[]) =>
      Promise.resolve(orders.filter((order) => symbols.includes(order.symbol)).map(filled)),
    ),
    getPositions: vi.fn(() =>
      Promise.resolve(
        orders.map((order) => ({
          symbol: order.symbol,
          qty: order.qty,
          side: order.side === 'buy' ? ('long' as const) : ('short' as const),
          avg_entry_price: order.limit_price ?? '0',
        })),
      ),
    ),
    getAccount: vi.fn().mockResolvedValue({ cash: '100000', equity: '100000' }),
  };
}

describe('withoutRefusedLse', () => {
  const context = { tradingDate: '2026-09-29' } as SleeveContext;
  const refusals = [{ scope: 'universe', parameter: 'X', ticket: '#1', message: 'kept' }] as const;
  const fake = (): Sleeve => ({
    id: 'fake',
    spec: {} as SleeveSpec,
    universe: () => ({ instruments: ['UP', 'ISF', 'RR_XLON', 'IUSA', 'SPY'], refusals }),
    decide: async () => ({ decisions: [], refusals: [] }),
  });

  it('returns the very same sleeve when the Saxo session is healthy', () => {
    const sleeve = fake();
    expect(withoutRefusedLse(sleeve, undefined)).toBe(sleeve);
  });

  it('drops every LSE line and UK stock from the universe, and only those, when the session is refused', () => {
    const wrapped = withoutRefusedLse(fake(), 'session lost');
    expect(wrapped.universe(context).instruments).toEqual(['UP', 'SPY']);
    expect(wrapped.universe(context).refusals).toEqual(refusals);
  });

  it('keeps the sleeve identity and its decide behaviour', async () => {
    const wrapped = withoutRefusedLse(fake(), 'session lost');
    expect(wrapped.id).toBe('fake');
    await expect(wrapped.decide(context, ['UP'])).resolves.toEqual({
      decisions: [],
      refusals: [],
    });
  });
});

describe('decisionSleeves', () => {
  it('registers no backtest-only trial id, so their CFD_SLEEVE_IDS entries never reach a cycle (#2105, #2143)', () => {
    const ids = decisionSleeves({} as DecisionSleeveInputs).map((sleeve) => sleeve.id);
    expect(ids).toEqual(['debate', 'arm2', 'signals']);
    for (const backtestOnly of [ARM2_UK_POOL_SLEEVE_ID, VOL_TARGET_TRIAL_SLEEVE_ID]) {
      expect(CFD_SLEEVE_IDS).toContain(backtestOnly);
      expect(ids).not.toContain(backtestOnly);
    }
  });
});

describe('venueOf', () => {
  it('homes LSE lines and UK single stocks at Saxo and every other name at Alpaca (#1914)', () => {
    expect(venueOf('ISF')).toBe('saxo');
    expect(venueOf('RR_XLON')).toBe('saxo');
    expect(venueOf('TSCO')).toBe('alpaca');
  });
});

describe('rootOptionsFor', () => {
  let directory: string | undefined;
  const tokenDirectory = mkdtempSync(join(tmpdir(), 'v2-live-token-'));
  const tokenPath = join(tokenDirectory, 'live.json');
  const configuredScreen = LSE_LIQUIDITY_SCREEN.value;
  beforeEach(() => {
    Object.assign(LSE_LIQUIDITY_SCREEN, { value: 1 });
  });
  afterEach(() => {
    Object.assign(LSE_LIQUIDITY_SCREEN, { value: configuredScreen });
    liveTokenFile.path = undefined;
    rmSync(tokenPath, { force: true });
    rmSync(`${tokenPath}.keepalive.json`, { force: true });
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  });
  afterAll(() => rmSync(tokenDirectory, { recursive: true, force: true }));

  const saxoSession = (clock: SimulatedClock, refreshTokenLifeMs: number) => ({
    environment: 'live' as const,
    accessToken: 'access-fixture',
    refreshToken: 'refresh-fixture',
    accessTokenExpiresAt: new Date(clock.now().getTime() - 60_000).toISOString(),
    refreshTokenExpiresAt: new Date(clock.now().getTime() + refreshTokenLifeMs).toISOString(),
    obtainedAt: new Date(clock.now().getTime() - 3_600_000).toISOString(),
  });

  async function composedFrom(clock: SimulatedClock) {
    const fixtures = await writeFixtures(
      ['ISF', 'IUSA'],
      Array.from({ length: 10 }, (_, i) => `US${i}`),
    );
    directory = fixtures.directory;
    liveTokenFile.path = tokenPath;
    const storePath = join(fixtures.directory, 'wired.sqlite');
    seededStore(storePath).close();
    return composeV2Root({
      ...fixtures,
      ...rootOptionsFor(true, ENTRY_DATE, {}, clock, { log: () => {} }),
      storePath,
    });
  }

  const universesOf = (root: ReturnType<typeof composeV2Root>) =>
    root.registry
      .list()
      .map(
        (sleeve) =>
          sleeve.universe({ tradingDate: ENTRY_DATE, macroDay: false, dryRun: true }).instruments,
      );
  const lseInstrumentsOf = (root: ReturnType<typeof composeV2Root>) =>
    universesOf(root)
      .flat()
      .filter((symbol) => isLseInstrument(symbol));

  it('reads the real live token file: an expired session journals SAXO_SESSION and hands every LSE slot to a US name (#1913)', async () => {
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`));
    writeTokenFile(tokenPath, saxoSession(clock, -1));
    const root = await composedFrom(clock);
    try {
      await root.run();
      expect(root.journal.newRefusals(ENTRY_DATE)).toContainEqual(
        expect.objectContaining({
          parameter: 'SAXO_SESSION',
          ticket: '#1876',
          message: expect.stringContaining('the Saxo live refresh token expired'),
        }),
      );
      expect(lseInstrumentsOf(root)).toEqual([]);
      expect(universesOf(root).map((universe) => universe.length)).toEqual([10, 10, 0]);
    } finally {
      root.close();
    }
  });

  it('reads the keep-alive verdict beside the token file: a lost session refuses too', async () => {
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`));
    writeTokenFile(tokenPath, saxoSession(clock, 1_800_000));
    writeKeepAliveState(tokenPath, {
      lostAt: clock.now().toISOString(),
      lostReason: 'refresh rejected',
    });
    const root = await composedFrom(clock);
    try {
      await root.run();
      expect(root.journal.newRefusals(ENTRY_DATE)).toContainEqual(
        expect.objectContaining({
          parameter: 'SAXO_SESSION',
          message: expect.stringContaining('refresh rejected'),
        }),
      );
      expect(lseInstrumentsOf(root)).toEqual([]);
    } finally {
      root.close();
    }
  });

  it('journals no refusal and keeps the LSE universe for a healthy session', async () => {
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`));
    writeTokenFile(tokenPath, saxoSession(clock, 1_800_000));
    const root = await composedFrom(clock);
    try {
      await root.run();
      expect(
        root.journal.newRefusals(ENTRY_DATE).filter((r) => r.parameter === 'SAXO_SESSION'),
      ).toEqual([]);
      expect(lseInstrumentsOf(root).length).toBeGreaterThan(0);
      expect(universesOf(root).map((universe) => universe.length)).toEqual([10, 10, 0]);
    } finally {
      root.close();
    }
  });
});

describe('composeV2Root', () => {
  let directory: string | undefined;
  afterEach(() => {
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  });

  it('logs an unreadable CFD catalogue and still composes with every CFD route closed', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const logs: LogEntry[] = [];
    const cfdCataloguePath = join(fixtures.directory, 'catalogue.json');
    writeFileSync(cfdCataloguePath, '{not json');
    const storePath = join(fixtures.directory, 'cfd.sqlite');
    seededStore(storePath).close();
    const root = composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: true,
      storePath,
      clock: new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`)),
      logger: { log: (entry) => logs.push(entry) },
      cfdCataloguePath,
    });
    try {
      expect(logs.filter((entry) => entry.event === 'v2_cfd_catalogue_unreadable')).toHaveLength(1);
    } finally {
      root.close();
    }
  });

  it('composes without a catalogue file and without logging when none exists', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const logs: LogEntry[] = [];
    const storePath = join(fixtures.directory, 'nocfd.sqlite');
    seededStore(storePath).close();
    const root = composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: true,
      storePath,
      clock: new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`)),
      logger: { log: (entry) => logs.push(entry) },
      cfdCataloguePath: join(fixtures.directory, 'absent.json'),
    });
    try {
      expect(logs.filter((entry) => entry.event === 'v2_cfd_catalogue_unreadable')).toEqual([]);
    } finally {
      root.close();
    }
  });

  it('restores a deleted FX file from its snapshot before composing, as the signals process needs (#2000)', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    writeFileSync(join(fixtures.directory, 'fx.snapshot.csv'), readFileSync(fixtures.fxPath));
    rmSync(fixtures.fxPath);
    const storePath = join(fixtures.directory, 'seed.sqlite');
    seededStore(storePath).close();
    const root = composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: true,
      storePath,
      clock: new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`)),
      cfdCataloguePath: join(fixtures.directory, 'absent.json'),
    });
    try {
      expect(readFileSync(fixtures.fxPath, 'utf8')).toBe(
        'DATE,XUDLUSS\n31 Dec 2025,1.25\n02 Jan 2026,1.26\n',
      );
    } finally {
      root.close();
    }
  });

  function cfdEntry(instrument: string, venue: Venue, side: OrderSide) {
    return {
      instrument,
      venue,
      side,
      leg: 'entry' as const,
      qty: 1,
      priceGbp: 100,
      feeGbp: 0,
      clientOrderId: `cfd-${instrument}`,
      tradingDate: ENTRY_DATE,
      stopGbp: undefined,
      targetGbp: undefined,
    };
  }

  async function cfdCarryRoot(options: Partial<V2RootOptions>) {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'carry.sqlite');
    seededStore(storePath).close();
    return composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: true,
      storePath,
      clock: new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`)),
      cfdCataloguePath: join(fixtures.directory, 'absent.json'),
      ...options,
    });
  }

  it("carries CFDs on the declared Saxo models, a short's borrow read from the catalogue quote or the 2% ceiling", async () => {
    const quoted = { symbol: 'TSLA', saxoSymbol: 'TSLA:xnas', uic: 1, borrowCostPerDay: 0.0001 };
    const cfdCatalogue = new CfdCatalogue({
      asOf: ENTRY_DATE,
      instruments: [quoted, { ...quoted, symbol: 'NVDA', uic: 2, borrowCostPerDay: undefined }].map(
        (row) => ({
          ...row,
          assetType: 'CfdOnStock' as const,
          currency: 'USD' as const,
          priceToContractFactor: 1,
          tradable: true,
          shortTradeDisabled: false,
        }),
      ),
    });
    const root = await cfdCarryRoot({ cfdCatalogue });
    try {
      root.books.applyFill('debate/primary', cfdEntry('TSLA', 'saxo_cfd_usd', 'sell'));
      root.books.applyFill('debate/primary', cfdEntry('NVDA', 'saxo_cfd_usd', 'sell'));
      root.books.applyFill('debate/primary', cfdEntry('AMD', 'saxo_cfd_usd', 'sell'));
      root.books.applyFill('debate/primary', cfdEntry('AAPL', 'saxo_cfd_usd', 'buy'));
      const day = root.books.markDay('debate/primary', ENTRY_DATE, () => 100, 1);
      expect(day.cfdBorrowAccrualGbp).toBeCloseTo(100 * 0.0001 + (2 * 100 * 0.02) / 360, 12);
      expect(day.cfdFinancingAccrualGbp).toBeCloseTo((100 * 0.072) / 360, 12);
    } finally {
      root.close();
    }
  });

  it('carries CFDs on an injected cost model over the declared one, with no catalogue quote', async () => {
    const declined = () => {
      throw new Error('fill-leg model not used by the mark');
    };
    const root = await cfdCarryRoot({
      cfdCosts: {
        fee: { fee: declined },
        spread: { halfSpreadBps: declined },
        financing: { dailyRate: (_venue, side) => (side === 'long' ? 0.01 : 0.002) },
        borrow: { dailyRate: (_venue, quoted) => quoted ?? 0.03 },
      },
    });
    try {
      root.books.applyFill('debate/primary', cfdEntry('TSLA', 'saxo_cfd_usd', 'sell'));
      const day = root.books.markDay('debate/primary', ENTRY_DATE, () => 100, 2);
      expect(day.cfdFinancingAccrualGbp).toBeCloseTo(100 * 0.002 * 2, 12);
      expect(day.cfdBorrowAccrualGbp).toBeCloseTo(100 * 0.03 * 2, 12);
    } finally {
      root.close();
    }
  });

  it('wires the #1881 secret guard into the LLM call log: a prompt carrying a known secret lands withheld (#1980)', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const secret = 'fake-alpaca-secret-in-a-headline';
    const storePath = join(fixtures.directory, 'guarded.sqlite');
    seededStore(storePath).close();
    const root = composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: true,
      storePath,
      clock: new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`)),
      logger: { log: () => {} },
      knownSecrets: () => [{ name: 'ALPACA_API_SECRET', value: secret }],
      newsSource: { headlines: () => Promise.resolve([`UP leaks ${secret}`]) },
    });
    try {
      await root.run();
      const rows = root.db
        .prepare('SELECT prompt, response, error_class FROM llm_call_log')
        .all() as { prompt: string | null; error_class: string | null }[];
      expect(rows.length).toBeGreaterThan(0);
      expect(
        rows.every((row) => row.prompt === null && row.error_class === 'secret_withheld'),
      ).toBe(true);
      expect(JSON.stringify(rows)).not.toContain(secret);
    } finally {
      root.close();
    }
  });

  it('dry run: sizes, reaches the dry-run broker, submits nothing, journals every LLM call and fill', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const logs: LogEntry[] = [];
    const logger: Logger = { log: (entry) => logs.push(entry) };
    const storePath = join(fixtures.directory, 'dry.sqlite');
    seededStore(storePath).close();
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`));
    const open = (tradingDate: string) =>
      composeV2Root({ ...fixtures, tradingDate, dryRun: true, storePath, clock, logger });
    const root = open(ENTRY_DATE);
    try {
      expect(root.registry.ids()).toEqual(['debate', 'arm2', 'signals']);
      expect(root.books.ids()).toEqual([
        'debate/primary',
        'debate/lessons',
        'debate/no-macro-gate',
        'arm2/technical-only',
        'signals/primary',
        'signals/no-veto',
      ]);
      const report = await root.run();
      expect(report).toMatchObject({
        decisions: 2,
        entries: 4,
        submitted_orders: 0,
        dry_run_refusals: 1,
        simulated_orders: 3,
        rejected_orders: 0,
        fills: 0,
        sleeves: ['debate', 'arm2', 'signals'],
      });
      expect(exitCodeFor(report)).toBe(0);
      const needsDavid = report.refusals.filter((refusal) => refusal.includes('needs David'));
      expect(needsDavid).toHaveLength(6);
      for (const parameter of [
        'CFD_COST_MODEL',
        'CFD_SPREAD_MODEL',
        'CFD_FINANCING_MODEL',
        'CFD_BORROW_MODEL',
        'CFD_RESTING_STOP_VERIFIED',
      ]) {
        expect(needsDavid.some((refusal) => refusal.includes(parameter))).toBe(false);
      }
      const decision = root.db
        .prepare('SELECT action, size_shares, stop_price FROM v2_decisions WHERE book_id = ?')
        .get('debate/primary') as { action: string; size_shares: number; stop_price: number };
      expect(decision.action).toBe('enter_long');
      expect(decision.size_shares).toBeGreaterThan(0);
      expect(decision.stop_price).toBeGreaterThan(0);
      expect(root.journal.orderFor(`v2-debate-primary-${ENTRY_DATE}-UP`)).toMatchObject({
        outcome: 'refused_dry_run',
        dry_run: true,
        payload: {
          size: decision.size_shares,
          approval: `entry:v2-debate-primary-${ENTRY_DATE}-UP:${decision.size_shares}`,
        },
      });
      expect(root.journal.orderFor(`v2-debate-no-macro-gate-${ENTRY_DATE}-UP`)).toMatchObject({
        outcome: 'simulated',
        payload: { approval: expect.stringMatching(/^entry:v2-debate-no-macro-gate-/) },
      });
      expect(root.journal.orderFor(`v2-arm2-technical-only-${ENTRY_DATE}-UP`)).toMatchObject({
        outcome: 'simulated',
        payload: { approval: expect.stringMatching(/^entry:v2-arm2-technical-only-/) },
      });
      expect(root.journal.orderFor(`v2-debate-lessons-${ENTRY_DATE}-UP`)).toMatchObject({
        outcome: 'simulated',
      });
      expect(count(root, 'v2_orders')).toBe(4);
      expect(count(root, 'v2_fills')).toBe(0);
      expect(report.books.map((book) => book.positions)).toEqual([0, 0, 0, 0, 0, 0]);
      const llmCalls = root.scriptedTransports.reduce((n, t) => n + t.calls.length, 0);
      expect(llmCalls).toBe(3);
      expect(count(root, 'llm_spend')).toBe(llmCalls);
      expect(count(root, 'llm_call_log')).toBe(llmCalls);
      expect(logs.some((entry) => entry.event === 'v2_llm_transport_scripted')).toBe(true);
      for (const transport of root.scriptedTransports) {
        for (const call of transport.calls) {
          expect(call.prompt).not.toMatch(/api[_-]?key|ALPACA|SAXO|account/i);
        }
      }
    } finally {
      root.close();
    }
    clock.advanceTo(new Date(`${NEXT_DATE}T07:00:00.000Z`));
    const next = open(NEXT_DATE);
    try {
      const report = await next.run();
      expect(report).toMatchObject({ fills: 4, entries: 0 });
      const size = next.journal.orderFor(`v2-debate-primary-${ENTRY_DATE}-UP`)?.payload.size;
      expect(next.books.position('debate/primary', 'UP')?.qty).toBe(size);
      const fx = new BarsMarketData(
        new ParquetBarsSource(fixtures.barStoreRoot, 'alpaca'),
        parseBoeGbpUsdCsv(readFileSync(fixtures.fxPath, 'utf8')),
      ).gbpUsdAtYearStart(2026);
      const fill = next.db
        .prepare('SELECT price_gbp, fee_gbp, trading_date FROM v2_fills WHERE book_id = ?')
        .get('debate/no-macro-gate') as {
        price_gbp: number;
        fee_gbp: number;
        trading_date: string;
      };
      expect(ENTRY_BAR_OPEN).toBeLessThan(LAST_CLOSE * 1.005);
      expect(fill.price_gbp * fx).toBeCloseTo(ENTRY_BAR_OPEN, 6);
      expect(fill.fee_gbp).toBeGreaterThan(0);
      expect(fill.trading_date).toBe(NEXT_DATE);
      expect(report.books.map((book) => book.positions)).toEqual([1, 1, 1, 1, 0, 0]);
    } finally {
      next.close();
    }
  });

  it('pushes a daily summary of the fixture cycle that ran since the previous one', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'summary.sqlite');
    seededStore(storePath).close();
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`));
    const open = (tradingDate: string) =>
      composeV2Root({
        ...fixtures,
        tradingDate,
        dryRun: true,
        storePath,
        clock,
        logger: { log: () => {} },
      });
    const first = open(ENTRY_DATE);
    try {
      await first.run();
    } finally {
      first.close();
    }
    clock.advanceTo(new Date(`${NEXT_DATE}T07:00:00.000Z`));
    const next = open(NEXT_DATE);
    const sent: string[] = [];
    try {
      const report = await next.run();
      await pushDailySummary(
        {
          db: next.db,
          clock,
          faults: next.faults,
          mode: 'dry-run',
          logger: { log: () => {} },
          notify: (text) => {
            sent.push(text);
            return Promise.resolve();
          },
        },
        report,
      );
    } finally {
      next.close();
    }
    expect(sent).toHaveLength(1);
    const lines = sent[0]?.split('\n') ?? [];
    expect(lines.slice(0, 2)).toEqual([
      `Samurai v2 daily summary ${NEXT_DATE} (dry-run)`,
      `Window: since the last cycle, ${ENTRY_DATE} 07:00 UTC`,
    ]);
    expect(
      lines.filter((line) => /^\S+\/\S+: equity /.test(line)).map((line) => line.split(':')[0]),
    ).toEqual([
      'debate/primary',
      'debate/lessons',
      'debate/no-macro-gate',
      'arm2/technical-only',
      'signals/primary',
      'signals/no-veto',
    ]);
    expect(lines).toContain(
      '  decisions 1; entries 0 placed, 1 filled, 0 rejected; exits 0; open 1',
    );
    expect(lines.at(-2)).toMatch(
      /^Faults since the last cycle: 0; fault-free weeks 0 \(2 counted days, no fault yet\)$/,
    );
    expect(lines.at(-1)).toMatch(/^LLM spend this month: \$\d+\.\d{2} of \$30\.00$/);
  });

  it('runOnce pushes the summary after the cycle, and a failing push keeps the exit code', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'run-once.sqlite');
    seededStore(storePath).close();
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`));
    const logs: LogEntry[] = [];
    const sent: string[] = [];
    const runOn = (tradingDate: string, notify: (text: string) => Promise<void>) =>
      runOnce(
        true,
        tradingDate,
        {},
        clock,
        { log: (entry) => logs.push(entry) },
        NO_BAR_REFRESH,
        notify,
        (options) => composeV2Root({ ...options, ...fixtures, storePath }),
      );
    const written = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(
        await runOn(ENTRY_DATE, (text) => {
          sent.push(text);
          return Promise.resolve();
        }),
      ).toBe(0);
      clock.advanceTo(new Date(`${NEXT_WEEKDAY}T07:00:00.000Z`));
      expect(await runOn(NEXT_WEEKDAY, () => Promise.reject(new Error('telegram down')))).toBe(0);
    } finally {
      written.mockRestore();
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(new RegExp(`^Samurai v2 daily summary ${ENTRY_DATE} \\(dry-run\\)\n`));
    expect(logs.filter((entry) => entry.event === 'v2_daily_summary_failed')).toEqual([
      expect.objectContaining({ level: 'warn', message: expect.stringContaining('telegram down') }),
    ]);
  });

  it('runOnce judges the late-wake cutoff at run start, before a bar refresh that runs past both opens (#1933)', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'run-start.sqlite');
    seededStore(storePath).close();
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T06:30:00.000Z`));
    const slowRefresh: BarRefresh = {
      run: () => {
        clock.advanceTo(new Date(`${ENTRY_DATE}T20:00:00.000Z`));
        return NO_BAR_REFRESH.run();
      },
    };
    const started: (Date | undefined)[] = [];
    const written = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await runOnce(
        true,
        ENTRY_DATE,
        {},
        clock,
        { log: () => {} },
        slowRefresh,
        () => Promise.resolve(),
        (options) => {
          started.push(options.runStartedAt);
          return composeV2Root({ ...options, ...fixtures, storePath });
        },
      );
    } finally {
      written.mockRestore();
    }
    const db = openSharedStore(storePath);
    try {
      const refusals = db
        .prepare('SELECT parameter FROM v2_refusals')
        .all()
        .map((row) => (row as { parameter: string }).parameter);
      expect(refusals).not.toContain('late_wake_entry_cutoff');
      const decisions = db.prepare('SELECT COUNT(*) AS n FROM v2_decisions').get() as { n: number };
      expect(decisions.n).toBeGreaterThan(0);
    } finally {
      db.close();
    }
    expect(started.map((instant) => instant?.toISOString())).toEqual([
      `${ENTRY_DATE}T06:30:00.000Z`,
    ]);
  });

  it('runOnce runs the cycle after a CFD catalogue fetch that never answers is cut at the cap (#2027)', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'cfd-cap.sqlite');
    seededStore(storePath).close();
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`));
    const never = () => new Promise<never>(() => undefined);
    const logs: LogEntry[] = [];
    const logger: Logger = { log: (entry) => void logs.push(entry) };
    const catalogue = cfdCatalogueRefreshFor(
      {},
      {
        tradingDate: ENTRY_DATE,
        constituents: ['AAPL'],
        path: join(fixtures.directory, 'cfd-catalogue.json'),
        storePath,
        logger,
        connect: () => ({
          api: { cfdInstrumentPage: never, cfdInstrumentDetails: never, cfdInfoPrices: never },
          stop: async () => undefined,
        }),
        timeLimitMs: 20,
      },
    );
    const written = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await runOnce(
        true,
        ENTRY_DATE,
        {},
        clock,
        logger,
        inSequence([catalogue, NO_BAR_REFRESH]),
        () => Promise.resolve(),
        (options) => composeV2Root({ ...options, ...fixtures, storePath }),
      );
    } finally {
      written.mockRestore();
    }
    expect(logs.filter((entry) => entry.event === 'v2_cfd_catalogue_refresh_timed_out')).toEqual([
      expect.objectContaining({ level: 'warn' }),
    ]);
    const db = openSharedStore(storePath);
    try {
      const decisions = db.prepare('SELECT COUNT(*) AS n FROM v2_decisions').get() as { n: number };
      expect(decisions.n).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it('journals one SAXO_SESSION refusal against #1876 when the LSE leg is refused, and none otherwise', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`));
    const open = (lseLegRefusal: string | undefined, storePath: string) => {
      seededStore(storePath).close();
      return composeV2Root({
        ...fixtures,
        tradingDate: ENTRY_DATE,
        dryRun: true,
        storePath,
        clock,
        logger: { log: () => {} },
        lseLegRefusal,
      });
    };
    const refused = open(
      'the Saxo live session was lost: run `npm run saxo:login`',
      join(fixtures.directory, 'a.sqlite'),
    );
    try {
      await refused.run();
      expect(refused.faults.faultsOn(ENTRY_DATE)).toContainEqual(
        expect.objectContaining({ kind: 'token_failure', code: 'SAXO_SESSION' }),
      );
      expect(refused.journal.newRefusals(ENTRY_DATE)).toContainEqual(
        expect.objectContaining({
          scope: 'data',
          parameter: 'SAXO_SESSION',
          ticket: '#1876',
          message: expect.stringContaining('npm run saxo:login'),
        }),
      );
    } finally {
      refused.close();
    }
    const healthy = open(undefined, join(fixtures.directory, 'b.sqlite'));
    try {
      await healthy.run();
      expect(
        healthy.journal.newRefusals(ENTRY_DATE).filter((r) => r.parameter === 'SAXO_SESSION'),
      ).toEqual([]);
    } finally {
      healthy.close();
    }
  });

  it('paper mode: the primary reaches AlpacaBrokerAdapter.submitBracket, the fill is ingested, and the bracket survives a restart', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'paper.sqlite');
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`));
    const alpacaClient = fakeAlpacaClient(clock);
    const transports: ScriptedTransport[] = [];
    seededStore(storePath).close();
    const open = (tradingDate: string, newsCalls: string[]) =>
      composeV2Root({
        ...fixtures,
        tradingDate,
        dryRun: false,
        storePath,
        nousBaseUrl: 'https://nous.test/v1',
        nousApiKey: 'present',
        clock,
        logger: { log: () => {} },
        transportFor: scriptedFactory(transports),
        alpacaClient,
        venueSessions: OPEN_EVERY_DAY,
        newsSource: {
          headlines: (symbol) => {
            newsCalls.push(symbol);
            return Promise.resolve(['UP beats on revenue']);
          },
        },
      });
    const newsCalls: string[] = [];
    const first = open(ENTRY_DATE, newsCalls);
    let report: CycleReport;
    try {
      report = await first.run();
      expect(report).toMatchObject({
        dry_run: false,
        entries: 4,
        submitted_orders: 1,
        simulated_orders: 3,
        dry_run_refusals: 0,
        fills: 1,
      });
      expect(exitCodeFor(report)).toBe(0);
      expect(newsCalls).toEqual(['UP']);
      expect(alpacaClient.submitOrder).toHaveBeenCalledTimes(1);
      expect(alpacaClient.submitOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          client_order_id: `v2-debate-primary-${ENTRY_DATE}-UP`,
          symbol: 'UP',
          side: 'buy',
          order_class: 'bracket',
          time_in_force: 'gtc',
        }),
      );
      const qty = Number(alpacaClient.orders[0]?.qty);
      expect(qty).toBeGreaterThan(0);
      expect(first.journal.orderFor(`v2-debate-primary-${ENTRY_DATE}-UP`)).toMatchObject({
        outcome: 'submitted',
        dry_run: false,
        payload: { approval: `entry:v2-debate-primary-${ENTRY_DATE}-UP:${qty}` },
      });
      expect(first.books.position('debate/primary', 'UP')?.qty).toBe(qty);
      expect(first.books.position('debate/no-macro-gate', 'UP')).toBeUndefined();
      expect(count(first, 'v2_fills')).toBe(1);
      expect(count(first, 'broker_brackets')).toBe(1);
      expect(
        transports
          .flatMap((t) => t.calls)
          .some((call) => call.prompt.includes('UP beats on revenue')),
      ).toBe(true);
    } finally {
      first.close();
    }
    clock.advanceTo(new Date(`${NEXT_DATE}T07:00:00.000Z`));
    const second = open(NEXT_DATE, newsCalls);
    try {
      const next = await second.run();
      expect(next).toMatchObject({ skipped: false, submitted_orders: 0, entries: 0 });
      expect(alpacaClient.getOrder).toHaveBeenCalled();
      expect(alpacaClient.submitOrder).toHaveBeenCalledTimes(1);
      expect(second.books.position('debate/primary', 'UP')?.marksHeld).toBe(2);
      expect(second.books.position('debate/no-macro-gate', 'UP')).toMatchObject({
        qty: Number(alpacaClient.orders[0]?.qty),
        marksHeld: 1,
      });
      expect(second.books.position('arm2/technical-only', 'UP')).toMatchObject({
        marksHeld: 1,
      });
      expect(
        second.db
          .prepare("SELECT status FROM v2_reconciles WHERE trading_date = ? AND source = 'broker'")
          .all(NEXT_DATE),
      ).toEqual([{ status: 'clean' }]);
    } finally {
      second.close();
    }
  });

  it('paper mode never compares cash: the unset cash tolerance refuses no entry, and the run says cash was not compared', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'paper.sqlite');
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`));
    const alpacaClient = fakeAlpacaClient(clock);
    seededStore(storePath).close();
    const root = composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: false,
      storePath,
      nousBaseUrl: 'https://nous.test/v1',
      nousApiKey: 'present',
      clock,
      logger: { log: () => {} },
      transportFor: scriptedFactory([]),
      alpacaClient,
      newsSource: { headlines: () => Promise.resolve(['UP beats on revenue']) },
    });
    try {
      const report = await root.run();
      expect(report).toMatchObject({ submitted_orders: 1, simulated_orders: 3 });
      expect(alpacaClient.submitOrder).toHaveBeenCalledTimes(1);
      expect(
        root.db
          .prepare(
            "SELECT parameter FROM v2_refusals WHERE parameter = 'RECONCILE_CASH_TOLERANCE_GBP' OR scope = 'reconcile'",
          )
          .all(),
      ).toEqual([]);
      expect(
        root.db.prepare("SELECT status, detail FROM v2_reconciles WHERE source = 'broker'").all(),
      ).toEqual([
        { status: 'clean', detail: 'cash not compared on paper (David 2026-09-29, #1872)' },
      ]);
    } finally {
      root.close();
    }
  });

  it('records a broker reconcile mismatch in the fault ledger through the composed root (#1878)', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'mismatch.sqlite');
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`));
    const alpacaClient = fakeAlpacaClient(clock);
    alpacaClient.getPositions = vi
      .fn()
      .mockResolvedValue([{ symbol: 'ZZZ', qty: '5', side: 'long', avg_entry_price: '10' }]);
    seededStore(storePath).close();
    const root = composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: false,
      storePath,
      nousBaseUrl: 'https://nous.test/v1',
      nousApiKey: 'present',
      clock,
      logger: { log: () => {} },
      transportFor: scriptedFactory([]),
      alpacaClient,
      newsSource: { headlines: () => Promise.resolve([]) },
    });
    try {
      const report = await root.run();
      expect(report.submitted_orders).toBe(0);
      expect(root.faults.faultsOn(ENTRY_DATE)).toContainEqual(
        expect.objectContaining({
          kind: 'reconcile_mismatch',
          code: 'BROKER_RECONCILE',
          detail: expect.stringContaining('position_missing_in_store ZZZ'),
        }),
      );
      expect(root.faults.faultFreeWeeks(ENTRY_DATE)).toMatchObject({
        weeks: 0,
        last_fault: ENTRY_DATE,
      });
    } finally {
      root.close();
    }
  });

  it("journals the broker's cash in lieu after a cycle while a broker estimate awaits it (#2001)", async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'cash-in-lieu.sqlite');
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`));
    const alpacaClient = fakeAlpacaClient(clock);
    let digestsAtRead: unknown;
    const listCashInLieu = vi.fn(async () => {
      digestsAtRead = root.db
        .prepare('SELECT COUNT(*) AS n FROM v2_input_digests WHERE trading_date = ?')
        .get(ENTRY_DATE);
      return [
        {
          id: 'cil-1',
          activity_type: 'CIL' as const,
          date: '2026-09-16',
          net_amount: '12.50',
          symbol: 'NVDA',
          qty: '0.5',
          status: 'executed' as const,
        },
      ];
    });
    alpacaClient.listCashInLieu = listCashInLieu;
    const seeded = seededStore(storePath);
    seeded
      .prepare(
        `INSERT INTO v2_orders (client_order_id, decision_id, book_id, trading_date, instrument,
           venue, leg, side, dry_run, outcome, payload, recorded_at)
         VALUES ('old-nvda', NULL, 'debate/primary', '2026-09-01', 'NVDA', 'alpaca', 'exit', 'sell',
           0, 'cancelled', '{}', '2026-09-01T14:00:00.000Z')`,
      )
      .run();
    seeded
      .prepare(
        `INSERT INTO v2_fills (fill_id, client_order_id, book_id, trading_date, instrument, venue,
           leg, side, qty, price_gbp, fee_gbp, recorded_at, fill_date, broker_mode)
         VALUES ('alpaca:cash-in-lieu:nvda', 'old-nvda', 'debate/primary', '2026-09-15', 'NVDA',
           'alpaca', 'cash_in_lieu', 'sell', 0.5, 20, 0, '2026-09-15T07:00:00.000Z', '2026-09-15',
           'paper')`,
      )
      .run();
    seeded.close();
    const root = composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: false,
      storePath,
      nousBaseUrl: 'https://nous.test/v1',
      nousApiKey: 'present',
      clock,
      logger: { log: () => {} },
      transportFor: scriptedFactory([]),
      alpacaClient,
      newsSource: { headlines: () => Promise.resolve([]) },
    });
    try {
      await root.run();
      expect(listCashInLieu).toHaveBeenCalledWith('2026-08-16', undefined);
      expect((digestsAtRead as { n: number }).n).toBeGreaterThan(0);
      expect(
        root.db
          .prepare(
            'SELECT venue, activity_id, instrument, amount_native, currency, status, trading_date FROM v2_cash_in_lieu',
          )
          .all(),
      ).toEqual([
        {
          venue: 'alpaca',
          activity_id: 'cil-1',
          instrument: 'NVDA',
          amount_native: 12.5,
          currency: 'USD',
          status: 'executed',
          trading_date: ENTRY_DATE,
        },
      ]);
    } finally {
      root.close();
    }
  });

  it('records the weekdays no cycle marked as missed runs, and a cycle that cannot take the lease as refused (#1878)', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'missed.sqlite');
    seededStore(storePath).close();
    const open = (tradingDate: string, leaseWait?: V2RootOptions['leaseWait']) =>
      composeV2Root({
        ...fixtures,
        tradingDate,
        dryRun: true,
        storePath,
        clock: new SimulatedClock(new Date(`${tradingDate}T07:00:00.000Z`)),
        logger: { log: () => {} },
        leaseWait,
      });
    const first = open(ENTRY_DATE);
    try {
      await first.run();
      expect(first.faults.faultsOn(ENTRY_DATE).map((fault) => fault.kind)).not.toContain(
        'missed_run',
      );
    } finally {
      first.close();
    }
    const later = '2026-09-23';
    const second = open(later);
    try {
      await second.run();
      const missed = second.db
        .prepare(
          "SELECT trading_date FROM v2_faults WHERE kind = 'missed_run' ORDER BY trading_date",
        )
        .all();
      expect(missed).toEqual([{ trading_date: '2026-09-21' }, { trading_date: '2026-09-22' }]);
    } finally {
      second.close();
    }
    const blocked = '2026-09-24';
    const third = open(blocked, { timeoutMs: 0, pollMs: 0, sleep: async () => {}, nowMs: () => 0 });
    try {
      new RunLease(third.db, new SimulatedClock(new Date(`${blocked}T06:59:00.000Z`))).tryAcquire(
        'signals',
      );
      await expect(third.run()).rejects.toThrow(/run lease not acquired/);
      expect(third.faults.faultsOn(blocked)).toEqual([
        expect.objectContaining({ kind: 'refused_cycle', code: 'v2_cycle_failed' }),
      ]);
    } finally {
      third.close();
    }
  });

  it('settles a closed trade into the outcome ledger after the cycle, and ledgers a failed write (#2146)', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'outcomes.sqlite');
    const seeded = seededStore(storePath);
    seeded.exec(
      `INSERT INTO v2_books (book_id, sleeve_id, variant, start_capital_gbp, cash_gbp, created_at)
         VALUES ('debate/retired', 'debate', 'retired', 300, 300, 'x');
       INSERT INTO v2_decisions (decision_id, book_id, trading_date, instrument, venue, inputs_hash,
           direction, confidence, action, reason, size_shares, stop_price, payload, recorded_at)
         VALUES ('d-old', 'debate/retired', '2026-09-01', 'OLD', 'alpaca', 'h', 'long', 0.6,
           'enter', 'r', 1, 18, '{}', 'x');
       INSERT INTO v2_orders (client_order_id, decision_id, book_id, trading_date, instrument, venue,
           leg, side, dry_run, outcome, payload, recorded_at)
         VALUES ('old-entry', 'd-old', 'debate/retired', '2026-09-01', 'OLD', 'alpaca', 'entry',
           'buy', 1, 'submitted', '{"stop":18,"target":23}', 'x');
       INSERT INTO v2_fills (fill_id, client_order_id, book_id, trading_date, instrument, venue, leg,
           side, qty, price_gbp, fee_gbp, recorded_at, broker_mode, price_native, fill_date)
         VALUES ('old-1', 'old-entry', 'debate/retired', '2026-09-02', 'OLD', 'alpaca', 'entry',
           'buy', 1, 16, 0, 'x', 'paper', 20, '2026-09-02'),
                ('old-2', 'old-entry', 'debate/retired', '2026-09-08', 'OLD', 'alpaca', 'target',
           'sell', 1, 18.4, 0, 'x', 'paper', 23, '2026-09-08');`,
    );
    seeded.close();
    const logs: LogEntry[] = [];
    const open = (path: string) =>
      composeV2Root({
        ...fixtures,
        tradingDate: ENTRY_DATE,
        dryRun: true,
        storePath: path,
        clock: new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`)),
        logger: { log: (entry) => logs.push(entry) },
      });
    const root = open(storePath);
    try {
      await root.run();
      expect(root.faults.faultsOn(ENTRY_DATE)).toEqual([]);
      expect(logs.filter((entry) => entry.event === 'v2_decision_outcomes')).toEqual([
        expect.objectContaining({ level: 'info', message: 'settled 1 closed trades (1 new)' }),
      ]);
      expect(
        root.db
          .prepare('SELECT decision_id, exit_reason, realised_pnl_gbp FROM v2_decision_outcomes')
          .all(),
      ).toEqual([
        { decision_id: 'd-old', exit_reason: 'target', realised_pnl_gbp: expect.closeTo(2.4) },
      ]);
    } finally {
      root.close();
    }

    const failing = join(fixtures.directory, 'outcomes-fail.sqlite');
    const store = seededStore(failing);
    store.exec('DROP TABLE v2_decision_outcomes');
    store.close();
    const broken = open(failing);
    try {
      const report = await broken.run();
      expect(report).toMatchObject({ trading_date: ENTRY_DATE, skipped: false });
      expect(broken.faults.faultsOn(ENTRY_DATE)).toEqual([
        expect.objectContaining({
          kind: 'refused_cycle',
          code: 'v2_decision_outcomes_failed',
          detail: expect.stringContaining('v2_decision_outcomes'),
        }),
      ]);
    } finally {
      broken.close();
    }
  });

  it('keeps the cycle report when the digest write fails, and journals the failure as a fault (#2028)', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'digest-fails.sqlite');
    const seeded = seededStore(storePath);
    seeded.exec(
      `CREATE TRIGGER digest_write_fails BEFORE INSERT ON v2_input_digests
       BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
    );
    seeded.close();
    const root = composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: true,
      storePath,
      clock: new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`)),
      logger: { log: () => {} },
    });
    try {
      const report = await root.run();
      expect(report).toMatchObject({ trading_date: ENTRY_DATE, skipped: false });
      expect(root.faults.faultsOn(ENTRY_DATE)).toEqual([
        expect.objectContaining({
          kind: 'refused_cycle',
          code: 'v2_input_digest_failed',
          detail: expect.stringContaining('disk I/O error'),
        }),
      ]);
      expect(count(root, 'v2_input_digests')).toBe(0);
      expect(count(root, 'v2_book_days')).toBeGreaterThan(0);
    } finally {
      root.close();
    }
  });

  it('never records a day both venues were closed as a missed run, and records a one-venue holiday (#1933)', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'holiday.sqlite');
    seededStore(storePath).close();
    const open = (tradingDate: string) =>
      composeV2Root({
        ...fixtures,
        tradingDate,
        dryRun: true,
        storePath,
        clock: new SimulatedClock(new Date(`${tradingDate}T06:30:00.000Z`)),
        logger: { log: () => {} },
      });
    const first = open(ENTRY_DATE);
    try {
      await first.run();
    } finally {
      first.close();
    }
    const later = open('2026-12-29');
    try {
      await later.run();
      const missed = (
        later.db.prepare("SELECT trading_date FROM v2_faults WHERE kind = 'missed_run'").all() as {
          trading_date: string;
        }[]
      ).map((row) => row.trading_date);
      expect(missed).toContain('2026-11-26');
      expect(missed).toContain('2026-12-28');
      expect(missed).not.toContain('2026-12-25');
    } finally {
      later.close();
    }
  });

  it('refuses every entry of a run that wakes after both opens, and still marks (#1933)', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'late.sqlite');
    seededStore(storePath).close();
    const root = composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: true,
      storePath,
      clock: new SimulatedClock(new Date(`${ENTRY_DATE}T20:00:00.000Z`)),
      logger: { log: () => {} },
    });
    try {
      const report = await root.run();
      expect(report).toMatchObject({ skipped: false, entries: 0 });
      expect(report.decisions).toBeGreaterThan(0);
      const late = root.db
        .prepare("SELECT COUNT(*) AS n FROM v2_refusals WHERE parameter = 'late_wake_entry_cutoff'")
        .get() as { n: number };
      expect(late.n).toBeGreaterThan(0);
      expect(root.books.lastDay('debate/primary')?.tradingDate).toBe(ENTRY_DATE);
    } finally {
      root.close();
    }
  });

  it('routes a UK stock to Marketaux through the real news wiring, journals the coverage and keeps the key out of every log', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const clock = new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`));
    const storePath = join(fixtures.directory, 'uk-news.sqlite');
    seededStore(storePath).close();
    const urls: string[] = [];
    const publishedAt = new Date(clock.now().getTime() - 20 * 3_600_000).toISOString();
    vi.stubGlobal(
      'fetch',
      vi.fn((url: URL) => {
        urls.push(String(url));
        const article = { title: 'UP beats on revenue', published_at: publishedAt, entities: [{}] };
        const body = { meta: { found: 1, returned: 1, limit: 3, page: 1 }, data: [article] };
        return Promise.resolve(new Response(JSON.stringify(body)));
      }),
    );
    vi.stubEnv('ALPACA_API_KEY', 'key');
    vi.stubEnv('ALPACA_API_SECRET', 'secret');
    const logs: LogEntry[] = [];
    const root = composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: false,
      storePath,
      nousBaseUrl: 'https://nous.test/v1',
      nousApiKey: 'present',
      clock,
      logger: { log: (entry) => logs.push(entry) },
      transportFor: scriptedFactory([]),
      alpacaClient: fakeAlpacaClient(clock),
      marketauxApiKey: 'mx-secret-key',
      isUkStock: (symbol) => symbol === 'UP',
    });
    try {
      await root.run();
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain('symbols=UP.L');
      expect(root.db.prepare('SELECT symbol, status, requested FROM v2_news').all()).toEqual([
        { symbol: 'UP', status: 'ok', requested: 1 },
      ]);
      expect(logs).toContainEqual(
        expect.objectContaining({
          event: 'v2_uk_news_coverage',
          message: 'UK news: 1 of 1 names had headlines, 0 NO_NEWS',
        }),
      );
      expect(JSON.stringify(logs)).not.toContain('mx-secret-key');
      const decision = root.db
        .prepare(
          "SELECT payload FROM v2_decisions WHERE instrument = 'UP' AND payload LIKE '%headlines%'",
        )
        .get() as { payload: string };
      expect(JSON.parse(decision.payload)).toMatchObject({ headlines: 1 });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      root.close();
    }
  });

  it('refuses entries but still runs without a capital config in force', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const root = composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: true,
      storePath: ':memory:',
      clock: new SimulatedClock(new Date(`${ENTRY_DATE}T07:00:00.000Z`)),
      logger: { log: () => {} },
    });
    try {
      expect(root.books.ids()).toEqual([]);
      const report = await root.run();
      expect(report).toMatchObject({ entries: 0, submitted_orders: 0, simulated_orders: 0 });
      expect(report.refusals.some((refusal) => refusal.includes('no capital config'))).toBe(true);
      expect(
        root.db.prepare("SELECT parameter FROM v2_refusals WHERE scope = 'capital'").get(),
      ).toEqual({ parameter: 'CAPITAL_CONFIG' });
      expect(count(root, 'v2_orders')).toBe(0);
    } finally {
      root.close();
    }
  });

  it('caps LLM calls at one in flight for the whole Nous account on the real transport factory', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const urls = new Set<string>();
    const authorizations = new Set<string>();
    const models: string[] = [];
    let inFlight = 0;
    let peak = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        urls.add(url);
        authorizations.add((init.headers as Record<string, string>).authorization);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight -= 1;
        const model = (JSON.parse(init.body as string) as { model: string }).model;
        models.push(model);
        const body = {
          model,
          choices: [
            { message: { content: '{"stance":"bullish","rationale":"x"}' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        };
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const root = composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: false,
      storePath: ':memory:',
      nousBaseUrl: 'https://nous.test/v1',
      nousApiKey: 'nous-secret-key',
      alpacaClient: fakeAlpacaClient(new SimulatedClock(new Date())),
      newsSource: NO_NEWS,
      logger: { log: () => {} },
    });
    try {
      const request = {
        prompt: 'hello',
        context: { analyst_views: [] },
        parseResponse: (raw: string) => ({ valid: true as const, data: raw }),
      };
      await Promise.all([
        root.panel.debaters.sonnet.complete(request),
        root.panel.judge.complete(request),
        root.panel.debaters.gpt.complete(request),
        root.panel.debaters.deepseek.complete(request),
      ]);
      expect(peak).toBe(1);
      expect([...urls]).toEqual(['https://nous.test/v1/chat/completions']);
      expect([...authorizations]).toEqual(['Bearer nous-secret-key']);
      expect(models.sort()).toEqual([
        'anthropic/claude-opus-5.5',
        'anthropic/claude-sonnet-5.5',
        'deepseek/deepseek-v4-pro-0813',
        'openai/gpt-5.5',
      ]);
      expect(count(root, 'llm_spend')).toBe(4);
    } finally {
      vi.unstubAllGlobals();
      root.close();
    }
  });

  it('logs each upstream model to stderr when the root is composed without a logger', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        const model = (JSON.parse(init.body as string) as { model: string }).model;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              model,
              choices: [{ message: { content: '{"stance":"bullish"}' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            }),
            { status: 200 },
          ),
        );
      }),
    );
    const root = composeV2Root({
      ...fixtures,
      tradingDate: ENTRY_DATE,
      dryRun: false,
      storePath: ':memory:',
      nousBaseUrl: 'https://nous.test/v1',
      nousApiKey: 'present',
      alpacaClient: fakeAlpacaClient(new SimulatedClock(new Date())),
      newsSource: NO_NEWS,
    });
    try {
      await root.panel.judge.complete({
        prompt: 'hello',
        context: { analyst_views: [] },
        parseResponse: (raw: string) => ({ valid: true as const, data: raw }),
      });
      const lines = stderr.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('v2_llm_upstream_model'));
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] ?? '')).toMatchObject({
        event: 'v2_llm_upstream_model',
        payload: { pinned: 'anthropic/claude-opus-5.5', upstream: 'anthropic/claude-opus-5.5' },
      });
    } finally {
      vi.unstubAllGlobals();
      stderr.mockRestore();
      root.close();
    }
  });

  it('refuses a paper run without LLM keys before opening the store', async () => {
    const fixtures = await writeFixtures();
    directory = fixtures.directory;
    const storePath = join(fixtures.directory, 'never.sqlite');
    expect(() =>
      composeV2Root({ ...fixtures, tradingDate: '2026-09-25', dryRun: false, storePath }),
    ).toThrow(/without NOUS_BASE_URL and a Nous key \(NOUS_DEBATE_API_KEY or NOUS_API_KEY\)/);
    expect(() =>
      composeV2Root({
        ...fixtures,
        tradingDate: '2026-09-25',
        dryRun: false,
        storePath,
        nousBaseUrl: '',
        nousApiKey: 'x',
      }),
    ).toThrow(/without NOUS_BASE_URL and a Nous key \(NOUS_DEBATE_API_KEY or NOUS_API_KEY\)/);
    expect(() =>
      composeV2Root({
        ...fixtures,
        tradingDate: '2026-09-25',
        dryRun: false,
        storePath,
        nousBaseUrl: 'https://nous.test/v1',
        nousApiKey: '',
      }),
    ).toThrow(/without NOUS_BASE_URL and a Nous key \(NOUS_DEBATE_API_KEY or NOUS_API_KEY\)/);
    expect(existsSync(storePath)).toBe(false);
  });

  it('refuses live mode', () => {
    expect(() =>
      composeV2Root({
        tradingDate: '2026-09-25',
        dryRun: true,
        samuraiMode: 'live',
        storePath: ':memory:',
      }),
    ).toThrow(/refuses SAMURAI_MODE=live/);
  });

  it('parses the CLI, detects LLM keys, and fails a dry run that submitted', () => {
    expect(parseCliArgs(['--dry-run', '--date', '2026-09-23'], '2026-09-25')).toEqual({
      dryRun: true,
      tradingDate: '2026-09-23',
    });
    expect(parseCliArgs([], '2026-09-25')).toEqual({ dryRun: false, tradingDate: '2026-09-25' });
    expect(() => parseCliArgs(['--date'], '2026-09-25')).toThrow(/--date needs/);
    expect(() => parseCliArgs(['--bogus'], '2026-09-25')).toThrow(/unknown argument/);
    expect(llmKeysPresent({ tradingDate: 'd', dryRun: true })).toBe(false);
    expect(
      llmKeysPresent({ tradingDate: 'd', dryRun: true, nousBaseUrl: 'a', nousApiKey: ' ' }),
    ).toBe(false);
    expect(
      llmKeysPresent({ tradingDate: 'd', dryRun: true, nousBaseUrl: ' ', nousApiKey: 'b' }),
    ).toBe(false);
    expect(
      llmKeysPresent({
        tradingDate: 'd',
        dryRun: true,
        nousBaseUrl: 'a',
        nousApiKey: 'b',
      }),
    ).toBe(true);
    const base = { submitted_orders: 0, dry_run: true } as CycleReport;
    expect(exitCodeFor(base)).toBe(0);
    expect(exitCodeFor({ ...base, submitted_orders: 1 })).toBe(1);
    expect(exitCodeFor({ ...base, submitted_orders: 1, dry_run: false })).toBe(0);
  });
});

describe('barsSourceFor', () => {
  it('warns once for a symbol both venue stores hold and serves it from neither (#1914)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'v2-root-clash-'));
    try {
      const store = await ParquetBarStore.open(directory);
      const bar: DailyBar = {
        date: '2026-09-01',
        open: 1,
        high: 1,
        low: 1,
        close: 1,
        volume: 1,
        rawClose: 1,
      };
      await store.write('alpaca', [
        { symbol: 'TSCO', bars: [bar] },
        { symbol: 'AAPL', bars: [bar] },
      ]);
      await store.write('saxo', [{ symbol: 'TSCO', bars: [bar] }]);
      store.close();
      const logs: LogEntry[] = [];
      const { bars, prime } = barsSourceFor(
        { barStoreRoot: directory },
        { log: (entry) => logs.push(entry) },
      );
      await prime();
      expect(bars.load('AAPL')?.bars).toEqual([bar]);
      expect(bars.load('TSCO')).toBeUndefined();
      expect(bars.load('TSCO')).toBeUndefined();
      expect(logs).toEqual([
        expect.objectContaining({
          level: 'warn',
          event: 'v2_bars_symbol_clash',
          message: expect.stringMatching(/^TSCO has bars on both alpaca and saxo/),
        }),
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('halfSpreadLookup', () => {
  let directory: string;
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('merges alpaca (positional) and saxo (p25_half_spread_bps column) spreads, defaulting the rest', () => {
    directory = mkdtempSync(join(tmpdir(), 'v2-spreads-'));
    const alpacaPath = join(directory, 'alpaca-spreads.csv');
    writeFileSync(alpacaPath, 'symbol,sessions,median_half_spread_bps\nAAPL,10,3\nBAD,1,abc\n');
    const saxoPath = join(directory, 'saxo-spreads.csv');
    writeFileSync(
      saxoPath,
      'symbol,uic,samples,p25_half_spread_bps,median_half_spread_bps,measured_at\nISF,4361,10,4,5,2026-09-23\nNEG,1,1,-1,-1,x\n',
    );
    const lookup = halfSpreadLookup(alpacaPath, saxoPath);
    expect(lookup('AAPL')).toBe(3);
    expect(lookup('ISF')).toBe(4);
    expect(lookup('BAD')).toBe(DEFAULT_HALF_SPREAD_BPS);
    expect(lookup('NEG')).toBe(DEFAULT_HALF_SPREAD_BPS);
    expect(lookup('UNKNOWN')).toBe(DEFAULT_HALF_SPREAD_BPS);
  });

  it('defaults every saxo instrument when the file is missing or lacks the p25 column', () => {
    directory = mkdtempSync(join(tmpdir(), 'v2-spreads-'));
    const alpacaPath = join(directory, 'alpaca-spreads.csv');
    writeFileSync(alpacaPath, 'symbol,sessions,median_half_spread_bps\nAAPL,10,3\n');
    const missingPath = join(directory, 'absent.csv');
    expect(existsSync(missingPath)).toBe(false);
    expect(halfSpreadLookup(alpacaPath, missingPath)('ISF')).toBe(DEFAULT_HALF_SPREAD_BPS);
    const noColumnPath = join(directory, 'no-column.csv');
    writeFileSync(noColumnPath, 'symbol,uic\nISF,4361\n');
    expect(halfSpreadLookup(alpacaPath, noColumnPath)('ISF')).toBe(DEFAULT_HALF_SPREAD_BPS);
  });
});

describe('nousOptionsFrom', () => {
  it('reads the Nous env exactly as v1 does: trimmed, NOUS_DEBATE_API_KEY first, NOUS_API_KEY as fallback', () => {
    expect(nousOptionsFrom({})).toEqual({ nousBaseUrl: undefined, nousApiKey: undefined });
    expect(
      nousOptionsFrom({ NOUS_BASE_URL: 'https://nous.test/v1', NOUS_DEBATE_API_KEY: '  ' }),
    ).toEqual({
      nousBaseUrl: undefined,
      nousApiKey: undefined,
    });
    expect(nousOptionsFrom({ NOUS_BASE_URL: '  ', NOUS_DEBATE_API_KEY: 'k' })).toEqual({
      nousBaseUrl: undefined,
      nousApiKey: undefined,
    });
    expect(
      nousOptionsFrom({
        NOUS_BASE_URL: ' https://nous.test/v1 ',
        NOUS_DEBATE_API_KEY: ' debate-key ',
      }),
    ).toEqual({ nousBaseUrl: 'https://nous.test/v1', nousApiKey: 'debate-key' });
    expect(
      nousOptionsFrom({ NOUS_BASE_URL: 'https://nous.test/v1', NOUS_API_KEY: 'shared' }),
    ).toEqual({
      nousBaseUrl: 'https://nous.test/v1',
      nousApiKey: 'shared',
    });
    expect(
      nousOptionsFrom({
        NOUS_BASE_URL: 'https://nous.test/v1',
        NOUS_DEBATE_API_KEY: 'debate-key',
        NOUS_API_KEY: 'shared',
      }),
    ).toEqual({ nousBaseUrl: 'https://nous.test/v1', nousApiKey: 'debate-key' });
  });

  it("ignores v1's model knobs: an unpriced NOUS_DEBATE_MODEL does not stop a v2 run", () => {
    expect(
      nousOptionsFrom({
        NOUS_BASE_URL: 'https://nous.test/v1',
        NOUS_DEBATE_API_KEY: 'debate-key',
        NOUS_DEBATE_MODEL: 'vendor/unpriced-model',
      }),
    ).toEqual({ nousBaseUrl: 'https://nous.test/v1', nousApiKey: 'debate-key' });
  });
});

describe('runAfterPinCheck', () => {
  it('runs no cycle when the pin check refuses', async () => {
    const run = vi.fn();
    await expect(
      runAfterPinCheck({ run }, () => Promise.reject(new Error('snapshot swapped'))),
    ).rejects.toThrow('snapshot swapped');
    expect(run).not.toHaveBeenCalled();
  });

  it('runs the cycle only after the pin check settles', async () => {
    const order: string[] = [];
    const report = { dry_run: false } as CycleReport;
    const result = await runAfterPinCheck(
      {
        run: () => {
          order.push('run');
          return Promise.resolve(report);
        },
      },
      async () => {
        await Promise.resolve();
        order.push('pins');
      },
    );
    expect(order).toEqual(['pins', 'run']);
    expect(result).toBe(report);
  });
});

describe('logNewRefusals', () => {
  it('warns once with the new refusals, and stays silent without any', () => {
    const entries: LogEntry[] = [];
    const logger = { log: (entry: LogEntry) => entries.push(entry) };
    const refusal = (parameter: string, message: string) => ({
      trading_date: '2026-09-28',
      scope: 'data',
      parameter,
      ticket: '#1',
      message,
    });
    const days: Record<string, ReturnType<typeof refusal>[]> = {
      '2026-09-28': [refusal('A', 'a'), refusal('B', 'b')],
    };
    const journal = { newRefusals: (date: string) => days[date] ?? [] };
    logNewRefusals(journal, '2026-09-28', logger);
    logNewRefusals(journal, '2026-09-29', logger);
    expect(entries).toEqual([
      {
        trace_id: 'v2-2026-09-28',
        stage: 'v2',
        level: 'warn',
        event: 'v2_new_refusals',
        message: 'A: a\nB: b',
      },
    ]);
  });
});

describe('logFaultFreeWeeks', () => {
  it('logs the weeks since the last fault, or says none was recorded', () => {
    const entries: LogEntry[] = [];
    const logger = { log: (entry: LogEntry) => entries.push(entry) };
    const tallies = {
      '2026-09-28': { weeks: 2, counted_days: 14, since: '2026-09-15', last_fault: '2026-09-14' },
      '2026-09-29': { weeks: 0, counted_days: 3, since: '2026-09-27', last_fault: undefined },
    };
    const faults = { faultFreeWeeks: (date: string) => tallies[date as keyof typeof tallies] };
    logFaultFreeWeeks(faults, '2026-09-28', logger);
    logFaultFreeWeeks(faults, '2026-09-29', logger);
    expect(entries).toEqual([
      {
        trace_id: 'v2-2026-09-28',
        stage: 'v2',
        level: 'info',
        event: 'v2_fault_free_weeks',
        message: '2 fault-free weeks (14 counted days, last fault 2026-09-14)',
        payload: tallies['2026-09-28'],
      },
      expect.objectContaining({
        message: '0 fault-free weeks (3 counted days, no fault recorded)',
      }),
    ]);
  });
});

describe('main', () => {
  const R2 = {
    R2_ACCESS_KEY_ID: 'a',
    R2_SECRET_ACCESS_KEY: 'b',
    R2_ENDPOINT: 'https://c.example',
    R2_BUCKET: 'd',
    LITESTREAM_SSE_C_KEY: 'e',
  };

  async function mainQuietly(
    argv: readonly string[],
    env: NodeJS.ProcessEnv,
    run?: CommandRunner,
    barRefresh?: BarRefresh,
  ) {
    const written = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      return await main(argv, env, run, undefined, barRefresh);
    } finally {
      written.mockRestore();
    }
  }

  it('reports a bad argument before asking for backup variables', async () => {
    await expect(mainQuietly(['--bogus'], {})).rejects.toThrow('unknown argument --bogus');
  });

  it('refuses a paper run without its backup variables', async () => {
    await expect(mainQuietly(['--date', '2026-09-28'], {})).rejects.toThrow(
      /paper run refuses without its Litestream backup/,
    );
  });

  it('restores missing stores before the cycle and still backs up when the cycle fails', async () => {
    const commands: string[] = [];
    const run: CommandRunner = (_bin, args) => {
      commands.push(args[0] ?? '');
      return Promise.resolve({ code: 0, output: args[0] === 'version' ? '0.5.17' : '' });
    };
    const calls: string[] = [];
    const barRefresh: BarRefresh = {
      run: () => {
        calls.push('refreshed');
        return Promise.resolve({ attempted: 0, updated: [], noNewBars: [], failed: [] });
      },
    };
    const research = join(mkdtempSync(join(tmpdir(), 'main-backup-')), 'research.sqlite');
    await expect(
      mainQuietly(
        ['--date', '2026-09-28'],
        { ...R2, SAMURAI_RESEARCH_STORE: research },
        run,
        barRefresh,
      ),
    ).rejects.toThrow(/without NOUS_BASE_URL and a Nous key/);
    expect(commands).toEqual(['version', 'restore', 'restore']);
    expect(calls).toEqual(['refreshed']);
  });

  it('restores the stores before refusing a paper run without Alpaca keys', async () => {
    const commands: string[] = [];
    const run: CommandRunner = (_bin, args) => {
      commands.push(args[0] ?? '');
      return Promise.resolve({ code: 0, output: args[0] === 'version' ? '0.5.17' : '' });
    };
    const research = join(mkdtempSync(join(tmpdir(), 'main-backup-')), 'research.sqlite');
    await expect(
      mainQuietly(['--date', '2026-09-28'], { ...R2, SAMURAI_RESEARCH_STORE: research }, run),
    ).rejects.toThrow(/ALPACA_API_KEY and ALPACA_API_SECRET must be set/);
    expect(commands).toEqual(['version', 'restore', 'restore']);
  });

  it('skips a day both venues are closed ahead of the bar refresh, journals why and still pings the heartbeat (#1933)', async () => {
    const home = process.cwd();
    const root = mkdtempSync(join(tmpdir(), 'main-closed-'));
    mkdirSync(join(root, 'data'));
    process.chdir(root);
    const run: CommandRunner = (_bin, args) =>
      Promise.resolve({ code: 0, output: args[0] === 'version' ? '0.5.17' : '' });
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const refreshed = vi.fn();
    const barRefresh: BarRefresh = {
      run: () => {
        refreshed();
        return Promise.resolve({ attempted: 0, updated: [], noNewBars: [], failed: [] });
      },
    };
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = await main(
        ['--date', '2026-12-25'],
        {
          ...R2,
          SAMURAI_RESEARCH_STORE: join(root, 'research.sqlite'),
          HEALTHCHECKS_PING_URL: 'https://hc.example/ping',
        },
        run,
        fetchImpl,
        barRefresh,
      );
      expect(code).toBe(0);
      expect(refreshed).not.toHaveBeenCalled();
      expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(['https://hc.example/ping']);
      const printed = JSON.parse(String(stdout.mock.calls[0]?.[0])) as CycleReport;
      expect(printed).toMatchObject({ trading_date: '2026-12-25', skipped: true, entries: 0 });
      const db = openSharedStore(join(root, V2_STORE_PATH));
      try {
        expect(
          db.prepare('SELECT trading_date, scope, parameter, ticket FROM v2_refusals').all(),
        ).toEqual([
          {
            trading_date: '2026-12-25',
            scope: 'cycle',
            parameter: 'venues_closed',
            ticket: '#1933',
          },
        ]);
        expect(db.prepare('SELECT outcome FROM v2_heartbeat_pings').all()).toEqual([
          { outcome: 'success' },
        ]);
      } finally {
        db.close();
      }
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      process.chdir(home);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('sends a failed cycle to Telegram as critical and its warnings silently', async () => {
    const run: CommandRunner = (_bin, args) =>
      Promise.resolve({ code: 0, output: args[0] === 'version' ? '0.5.17' : '' });
    const research = join(mkdtempSync(join(tmpdir(), 'main-alerts-')), 'research.sqlite');
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const env = {
      ...R2,
      SAMURAI_RESEARCH_STORE: research,
      TELEGRAM_BOT_TOKEN: 'bot-token',
      TELEGRAM_CHAT_ID: 'chat',
    };
    const written = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(
        main(['--date', '2026-09-28'], env, run, fetchImpl, NO_BAR_REFRESH),
      ).rejects.toThrow(/without NOUS_BASE_URL/);
    } finally {
      written.mockRestore();
    }
    const sent = fetchImpl.mock.calls.map(([url, init]) => [url, JSON.parse(init.body)]);
    expect(sent.map(([url]) => url)).toEqual([
      'https://api.telegram.org/botbot-token/sendMessage',
      'https://api.telegram.org/botbot-token/sendMessage',
    ]);
    const [critical, warning] = sent.map(([, body]) => body);
    expect(critical.disable_notification).toBe(false);
    expect(critical.text).toMatch(
      /^Samurai v2 CRITICAL\nv2_cycle_failed: v2 root refuses a paper run without NOUS_BASE_URL/,
    );
    expect(warning).toMatchObject({ chat_id: 'chat', disable_notification: true });
    expect(warning.text).toContain('v2_heartbeat_unset: HEALTHCHECKS_PING_URL is not set');
  });
});

describe('newsWiringFor', () => {
  const NOW = new Date('2026-09-29T07:00:00.000Z');
  const options = {
    tradingDate: '2026-09-29',
    dryRun: false,
    isUkStock: (symbol: string) => symbol === 'VOD',
    marketauxApiKey: '',
  };
  const quiet: Logger = { log: () => {} };
  beforeEach(() => {
    vi.stubEnv('ALPACA_API_KEY', 'key');
    vi.stubEnv('ALPACA_API_SECRET', 'secret');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  const rows = (db: StoreHandle) => db.prepare('SELECT symbol, status, reason FROM v2_news').all();

  it('journals no_key for a UK stock when MARKETAUX_API_KEY is empty, and leaves ETFs and dry runs alone', async () => {
    const db = migratedMemoryStore();
    const { news, ukNews } = newsWiringFor(options, db, quiet);
    expect(ukNews).toBeDefined();
    expect(await news.headlines('ISF', '2026-09-29', NOW)).toEqual([]);
    expect(rows(db)).toEqual([]);
    expect(await news.headlines('VOD', '2026-09-29', NOW)).toEqual([]);
    expect(rows(db)).toEqual([{ symbol: 'VOD', status: 'no_key', reason: 'no_api_key' }]);

    const dryDb = migratedMemoryStore();
    const dry = newsWiringFor({ ...options, dryRun: true, marketauxApiKey: 'k' }, dryDb, quiet);
    expect(dry.ukNews).toBeUndefined();
    expect(await dry.news.headlines('VOD', '2026-09-29', NOW)).toEqual([]);
    expect(rows(dryDb)).toEqual([]);
  });

  it('treats an unset key like an empty one', async () => {
    const db = migratedMemoryStore();
    const { news } = newsWiringFor({ ...options, marketauxApiKey: undefined }, db, quiet);
    await news.headlines('VOD', '2026-09-29', NOW);
    expect(rows(db)).toEqual([{ symbol: 'VOD', status: 'no_key', reason: 'no_api_key' }]);
  });

  it('sends every non-ETF name to the US source until a pool supplies UK stocks', async () => {
    const db = migratedMemoryStore();
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL) => {
        urls.push(String(url));
        return Promise.resolve(new Response(JSON.stringify({ news: [], next_page_token: null })));
      }),
    );
    const { news } = newsWiringFor({ ...options, isUkStock: undefined }, db, quiet);
    expect(await news.headlines('VOD', '2026-09-29', NOW)).toEqual([]);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('alpaca.markets');
    expect(rows(db)).toEqual([{ symbol: 'VOD', status: 'no_news', reason: '' }]);
  });

  it('never sends a UK single stock to Alpaca news by default (#1914)', async () => {
    const db = migratedMemoryStore();
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL) => {
        urls.push(String(url));
        return Promise.resolve(new Response(JSON.stringify({ news: [], next_page_token: null })));
      }),
    );
    const { news } = newsWiringFor({ ...options, isUkStock: undefined }, db, quiet);
    expect(await news.headlines('RR_XLON', '2026-09-29', NOW)).toEqual([]);
    expect(urls.filter((url) => url.includes('alpaca.markets'))).toEqual([]);
  });

  it('journals US headlines to v2_news without the keys or request headers (#1981)', async () => {
    vi.stubEnv('ALPACA_API_KEY', 'alpaca-key-id-0123456789');
    vi.stubEnv('ALPACA_API_SECRET', 'alpaca-secret-0123456789');
    const db = migratedMemoryStore();
    const news = {
      news: [
        {
          id: 101,
          headline: 'NVDA wins order',
          summary: 'body text',
          author: 'a',
          symbols: ['NVDA'],
          source: 'benzinga',
          url: 'https://example.test/a',
          created_at: '2026-09-28T13:00:00Z',
          updated_at: '2026-09-28T13:00:00Z',
        },
      ],
      next_page_token: null,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(JSON.stringify(news)))),
    );
    const wiring = newsWiringFor({ ...options, isUkStock: undefined }, db, quiet);
    expect(await wiring.news.headlines('NVDA', '2026-09-29', NOW)).toEqual(['NVDA wins order']);
    const stored = db.prepare('SELECT * FROM v2_news').all();
    expect(stored).toMatchObject([
      {
        symbol: 'NVDA',
        provider: 'alpaca',
        status: 'ok',
        headlines: JSON.stringify([
          { title: 'NVDA wins order', publishedAt: '2026-09-28T13:00:00.000Z', sourceId: '101' },
        ]),
      },
    ]);
    const dump = JSON.stringify(stored);
    for (const forbidden of [
      'alpaca-key-id',
      'alpaca-secret',
      'APCA',
      'body text',
      'example.test',
    ]) {
      expect(dump).not.toContain(forbidden);
    }
  });

  it('uses an injected news source untouched', async () => {
    const db = migratedMemoryStore();
    const injected = { headlines: () => Promise.resolve(['injected']) };
    const { news, ukNews } = newsWiringFor({ ...options, newsSource: injected }, db, quiet);
    expect(news).toBe(injected);
    expect(ukNews).toBeUndefined();
  });

  it('reads the key from MARKETAUX_API_KEY', () => {
    const clock = new SimulatedClock(NOW);
    expect(
      rootOptionsFor(false, '2026-09-29', { MARKETAUX_API_KEY: 'from-env' }, clock, quiet),
    ).toMatchObject({
      marketauxApiKey: 'from-env',
    });
    expect(rootOptionsFor(false, '2026-09-29', {}, clock, quiet).marketauxApiKey).toBeUndefined();
  });
});

describe('splitFeedFor (#2025)', () => {
  const NOW = new Date('2026-10-05T07:00:00.000Z');
  const base: V2RootOptions = { tradingDate: '2026-10-05', dryRun: false };
  const QUIET_FAULTS = providerAuthFaults({ log: () => {} });

  function fakeFetch(seen: URL[]): typeof fetch {
    return (async (input: URL) => {
      seen.push(input);
      return new Response(
        JSON.stringify(input.host === 'eodhd.com' ? [] : { corporate_actions: {} }),
      );
    }) as typeof fetch;
  }

  it('is absent with no EODHD key, a blank one, or on a dry run', () => {
    const clock = new SimulatedClock(NOW);
    const db = migratedMemoryStore();
    expect(splitFeedFor(base, db, clock, QUIET_FAULTS)).toBeUndefined();
    expect(splitFeedFor({ ...base, eodhdApiKey: '  ' }, db, clock, QUIET_FAULTS)).toBeUndefined();
    expect(
      splitFeedFor({ ...base, dryRun: true, eodhdApiKey: 'eodhd-key' }, db, clock, QUIET_FAULTS),
    ).toBeUndefined();
  });

  it('reads EODHD with the trimmed key and Alpaca with the data pair, journalling both', async () => {
    const clock = new SimulatedClock(NOW);
    const db = migratedMemoryStore();
    const seen: URL[] = [];
    const feed = splitFeedFor(
      {
        ...base,
        eodhdApiKey: ' eodhd-key ',
        alpacaDataCredentials: { apiKey: 'k', apiSecret: 's' },
        splitFetch: fakeFetch(seen),
      },
      db,
      clock,
      QUIET_FAULTS,
    );
    await feed?.refresh(
      [{ instrument: 'AAPL', exchange: 'US', after: '2026-10-01' }],
      '2026-10-05',
    );
    expect(seen.map((url) => url.host)).toEqual(['eodhd.com', 'data.alpaca.markets']);
    expect(seen[0]?.searchParams.get('api_token')).toBe('eodhd-key');
    expect(feed?.sources('AAPL', 'US', '2026-10-05')).toMatchObject({
      eodhd: [{ symbol: 'AAPL.US', asOf: '2026-10-05', splits: [] }],
      alpaca: [{ symbol: 'AAPL', asOf: '2026-10-05', splits: [] }],
    });
    expect(JSON.stringify(db.prepare('SELECT * FROM v2_split_reads').all())).not.toContain(
      'eodhd-key',
    );
  });

  it('raises one EODHD auth fault for a day whose split and dividend reads all answer 401 (#2224)', async () => {
    const clock = new SimulatedClock(NOW);
    const db = migratedMemoryStore();
    const logs: LogEntry[] = [];
    const authFaults = providerAuthFaults({ log: (entry) => logs.push(entry) });
    const options: V2RootOptions = {
      ...base,
      eodhdApiKey: 'eodhd-key',
      alpacaDataCredentials: { apiKey: 'k', apiSecret: 's' },
      splitFetch: (async (input: URL) =>
        input.host === 'eodhd.com'
          ? new Response('', { status: 401 })
          : new Response(JSON.stringify({ corporate_actions: {} }))) as typeof fetch,
    };
    await splitFeedFor(options, db, clock, authFaults)?.refresh(
      [
        { instrument: 'AAPL', exchange: 'US', after: '2026-10-01' },
        { instrument: 'MSFT', exchange: 'US', after: '2026-10-01' },
      ],
      '2026-10-05',
    );
    await dividendFeedFor(options, db, clock, authFaults)?.refresh([
      { instrument: 'AAPL', exchange: 'US', after: '2026-10-01', through: '2026-10-04' },
    ]);
    expect(logs.map(({ level, event }) => ({ level, event }))).toEqual([
      { level: 'error', event: 'v2_provider_auth_failed' },
    ]);
    expect(logs[0]?.message).not.toContain('eodhd-key');
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM v2_split_reads WHERE reason = 'http_401'").get(),
    ).toEqual({ n: 2 });
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM v2_dividend_reads WHERE reason = 'http_401'").get(),
    ).toEqual({ n: 1 });
  });

  it('records a missing Alpaca pair as a failed read', async () => {
    const seen: URL[] = [];
    const db = migratedMemoryStore();
    const feed = splitFeedFor(
      { ...base, eodhdApiKey: 'eodhd-key', splitFetch: fakeFetch(seen) },
      db,
      new SimulatedClock(NOW),
      QUIET_FAULTS,
    );
    await feed?.refresh(
      [{ instrument: 'AAPL', exchange: 'US', after: '2026-10-01' }],
      '2026-10-05',
    );
    expect(seen).toHaveLength(1);
    expect(
      db.prepare('SELECT source, status, reason FROM v2_split_reads ORDER BY read_id').all(),
    ).toEqual([
      { source: 'eodhd', status: 'ok', reason: '' },
      { source: 'alpaca', status: 'error', reason: 'no_alpaca_key' },
    ]);
  });

  it('takes the EODHD key and the Alpaca paper pair from the environment', () => {
    const clock = new SimulatedClock(NOW);
    const quiet: Logger = { log: () => {} };
    const env = { EODHD_API_KEY: 'e', ALPACA_API_KEY: 'k', ALPACA_API_SECRET: 's' };
    expect(rootOptionsFor(false, '2026-10-05', env, clock, quiet)).toMatchObject({
      eodhdApiKey: 'e',
      alpacaDataCredentials: { apiKey: 'k', apiSecret: 's' },
    });
    const bare = rootOptionsFor(false, '2026-10-05', {}, clock, quiet);
    expect(bare.eodhdApiKey).toBeUndefined();
    expect(bare.alpacaDataCredentials).toBeUndefined();
    for (const half of [
      { ALPACA_API_KEY: 'k' },
      { ALPACA_API_SECRET: 's' },
      { ALPACA_API_KEY: '', ALPACA_API_SECRET: 's' },
    ]) {
      expect(
        rootOptionsFor(false, '2026-10-05', half, clock, quiet).alpacaDataCredentials,
      ).toBeUndefined();
    }
  });
});
