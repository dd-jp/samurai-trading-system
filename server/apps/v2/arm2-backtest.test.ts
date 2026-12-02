import { describe, expect, it } from 'vitest';
import type { BookSpec, MarketData, Sleeve, SleeveDecision } from '../../../contracts/index.js';
import type { BarSeries, DailyBar } from '../../shared/index.js';
import { SimulatedClock } from '../../shared/index.js';
import {
  ARM2_BACKTEST_SPEC,
  arm2BacktestSleeve,
  VOL_TARGET_TRIAL_SIZING,
  volTargetTrialArms,
} from './arm2-backtest.js';
import type { BacktestTrial } from './backtest.js';
import {
  addDays,
  BarsMarketData,
  CfdCatalogue,
  CfdCatalogueArchive,
  isCfdVenue,
  parseBoeGbpUsdCsv,
} from './data/index.js';
import { V2RiskGate } from './risk/index.js';
import {
  ARM2_ENTRY_THRESHOLDS,
  ARM2_SLEEVE_SPEC,
  CFD_ENTRY_GATES,
  CFD_SLEEVE_IDS,
  cfdEntryRefusal,
  createArm2Sleeve,
  VOL_TARGET_TRIAL_SLEEVE_ID,
} from './signal/index.js';
import { UNSET } from './signal/parameters.js';

function trending(symbol: string, days: number, drift = 0.001): BarSeries {
  const bars: DailyBar[] = [];
  const origin = Date.UTC(2024, 0, 1);
  for (let i = 0; i < days; i += 1) {
    const close = 100 * (1 + drift * i);
    bars.push({
      date: new Date(origin + i * 86_400_000).toISOString().slice(0, 10),
      open: close,
      high: close * 1.01,
      low: close * 0.99,
      close,
      volume: 1_000_000,
      rawClose: close,
    });
  }
  return { symbol, bars };
}

const UP = trending('UP', 260);
const DOWN = trending('DOWN', 260, -0.001);
const SPY = trending('SPY', 260);
const bars = {
  load: (symbol: string) => [UP, DOWN, SPY].find((series) => series.symbol === symbol),
};
const market = { gbpUsdAtYearStart: () => 1.25 } as unknown as MarketData;
const tradingDate = addDays(UP.bars.at(-1)?.date ?? '', 1);

function shortableDown(): CfdCatalogue {
  return new CfdCatalogue({
    asOf: tradingDate,
    instruments: [
      {
        symbol: 'DOWN',
        saxoSymbol: 'DOWN:xnys',
        uic: 7,
        assetType: 'CfdOnStock',
        currency: 'USD',
        priceToContractFactor: 1,
        tradable: true,
        shortTradeDisabled: false,
        borrowCostPerDay: 0.005 / 360,
      },
    ],
  });
}

describe('arm2BacktestSleeve (#1860)', () => {
  it("decides arm 2's entries under its own id with arm 2's spec, validated by backtest", async () => {
    const sleeve = arm2BacktestSleeve({ bars, constituents: () => ['UP'] }, 'arm2-copy')(market);
    expect(sleeve.id).toBe('arm2-copy');
    expect(sleeve.spec).toEqual({ ...ARM2_SLEEVE_SPEC, validation: 'backtest' });
    const context = { tradingDate, macroDay: false, dryRun: true };
    const universe = sleeve.universe(context);
    expect(universe.instruments).toEqual(['UP']);
    const output = await sleeve.decide(context, universe.instruments);
    expect(output.decisions).toHaveLength(1);
    expect(output.decisions[0]).toMatchObject({
      sleeve_id: 'arm2-copy',
      instrument: 'UP',
      venue: 'alpaca',
      action: 'enter_long',
      price: UP.bars.at(-1)?.rawClose,
    });
  });

  it('#1750: a retuned sizing moves the stop it decides and the spec the gate sizes by', async () => {
    const context = { tradingDate, macroDay: false, dryRun: true };
    const decided = async (sizing?: typeof ARM2_SLEEVE_SPEC.sizing) => {
      const sleeve = arm2BacktestSleeve({ bars, constituents: () => ['UP'] }, 'r', sizing)(market);
      const [decision] = (await sleeve.decide(context, ['UP'])).decisions;
      return { spec: sleeve.spec, decision: decision as SleeveDecision };
    };
    const base = await decided();
    const sizing = { ...ARM2_SLEEVE_SPEC.sizing, stopAtrMultiple: 2.5, timeStopTradingDays: 15 };
    const retuned = await decided(sizing);
    const { price, atr } = base.decision as { price: number; atr: number };
    expect(base.decision.stop_price).toBeCloseTo(price - 2 * atr, 10);
    expect(retuned.decision.stop_price).toBeCloseTo(price - 2.5 * atr, 10);
    expect(retuned.spec).toEqual({ ...ARM2_BACKTEST_SPEC, sizing });
    expect(base.spec).toEqual(ARM2_BACKTEST_SPEC);
  });

  it('hashes the same inputs as arm 2 itself', async () => {
    const context = { tradingDate, macroDay: false, dryRun: true };
    const copy = arm2BacktestSleeve({ bars, constituents: () => ['UP'] }, 'arm2-copy')(market);
    const live = createArm2Sleeve({
      bars,
      constituents: () => ['UP'],
      venueFor: () => 'alpaca',
      market,
      clock: new SimulatedClock(new Date(`${tradingDate}T07:00:00.000Z`)),
    });
    const hash = async (sleeve: Sleeve) =>
      (await sleeve.decide(context, ['UP'])).decisions[0]?.inputs_hash;
    expect(await hash(copy)).toHaveLength(64);
    expect(await hash(copy)).toBe(await hash(live));
  });

  it('#2105: routes a short by the archived catalogue in force, and fails closed before it', async () => {
    const snapshot = shortableDown();
    const decide = async (cfdCatalogues: CfdCatalogueArchive | undefined) => {
      const sleeve = arm2BacktestSleeve(
        { bars, constituents: () => ['DOWN'], cfdCatalogues },
        'arm2',
      )(market);
      const output = await sleeve.decide({ tradingDate, macroDay: false, dryRun: true }, ['DOWN']);
      return output.decisions[0];
    };
    expect(await decide(new CfdCatalogueArchive([snapshot]))).toMatchObject({
      action: 'enter_short',
      venue: 'saxo_cfd_usd',
    });
    const later = new CfdCatalogue({ asOf: addDays(tradingDate, 1), instruments: [] });
    for (const archive of [new CfdCatalogueArchive([later]), undefined]) {
      expect(await decide(archive)).toMatchObject({
        action: 'skip',
        venue: 'alpaca',
        reason: 'short_unavailable:cfd_not_backtested',
      });
    }
  });

  it.each([
    ['unset', UNSET],
    ['false', false],
  ])('#2105: refuses the backtest short while a CFD entry gate is %s', async (_, value) => {
    const gates = CFD_ENTRY_GATES.map((gate) =>
      gate.parameter.name === 'CFD_RESTING_STOP_VERIFIED'
        ? { ...gate, parameter: { ...gate.parameter, value } }
        : gate,
    );
    const sleeve = arm2BacktestSleeve(
      {
        bars,
        constituents: () => ['DOWN'],
        cfdCatalogues: new CfdCatalogueArchive([shortableDown()]),
        cfdEntryGates: gates,
      },
      'arm2',
    )(market);
    const output = await sleeve.decide({ tradingDate, macroDay: false, dryRun: true }, ['DOWN']);
    expect(output.decisions[0]).toMatchObject({
      action: 'skip',
      reason: 'short_unavailable:cfd_resting_stop_unverified',
    });
  });

  it('keeps arm 2 itself forward-paper only', () => {
    expect(ARM2_SLEEVE_SPEC.validation).toBe('forward-paper');
    expect(ARM2_BACKTEST_SPEC.validation).toBe('backtest');
  });
});

describe('volTargetTrialArms (#1860)', () => {
  it('scales only the trial copy, at 25% a year over 20 days, and identifies it by arm 2 entries', () => {
    const arms = volTargetTrialArms({ bars, constituents: () => ['UP'] });
    expect(VOL_TARGET_TRIAL_SIZING).toEqual({
      annualTargetVol: 0.25,
      windowBars: 20,
      sleeveIds: [VOL_TARGET_TRIAL_SLEEVE_ID],
    });
    expect(arms.trial.sleeve(market).id).toBe(VOL_TARGET_TRIAL_SLEEVE_ID);
    expect(arms.baseline.sleeve(market).id).toBe('arm2');
    expect(arms.trial.config).toEqual({
      entries: 'arm2',
      arm2_entry_thresholds: ARM2_ENTRY_THRESHOLDS.value,
    });
    expect(arms.baseline.config).toEqual({ benchmark: 'arm2' });
  });

  it('#2105 ruling 2026-10-11: gives the trial arm the CFD verdict its arm 2 baseline gets', async () => {
    const snapshot = shortableDown();
    const priced = new BarsMarketData(bars, parseBoeGbpUsdCsv('DATE,XUDLUSS\n29 Dec 2023,1.27\n'));
    const arms = volTargetTrialArms({
      bars,
      constituents: () => ['DOWN'],
      cfdCatalogues: new CfdCatalogueArchive([snapshot]),
    });
    const risk = new V2RiskGate({
      books: { lastDay: () => undefined },
      capital: {
        inForce: () => ({
          year: 2024,
          effectiveFrom: '2024-01-01',
          startCapitalGbp: 10_000,
          lossCapGbp: 1_500,
        }),
      },
      cfdSleeveIds: CFD_SLEEVE_IDS,
      market: priced,
      spec: () => ARM2_BACKTEST_SPEC,
      venueRefusal: (venue) => (isCfdVenue(venue) ? cfdEntryRefusal() : undefined),
      volTarget: VOL_TARGET_TRIAL_SIZING,
    });
    const verdict = async (arm: BacktestTrial) => {
      const sleeve = arm.sleeve(priced);
      const output = await sleeve.decide({ tradingDate, macroDay: false, dryRun: true }, ['DOWN']);
      const decision = output.decisions[0] as SleeveDecision;
      const book: BookSpec = {
        id: `${sleeve.id}/technical-only`,
        sleeve: sleeve.id,
        variant: 'technical-only',
        instantiated: true,
      };
      const approval = risk.approveEntry({
        book,
        decision,
        clientOrderId: sleeve.id,
        tradingDate,
        equityGbp: 3_000,
        macroDay: false,
      });
      return {
        action: decision.action,
        venue: decision.venue,
        refusal: 'refusal' in approval ? approval.refusal : undefined,
        side: approval.order?.side,
      };
    };
    const baseline = await verdict(arms.baseline);
    expect(baseline).toEqual({
      action: 'enter_short',
      venue: 'saxo_cfd_usd',
      refusal: undefined,
      side: 'sell',
    });
    expect(await verdict(arms.trial)).toEqual(baseline);
  });
});
