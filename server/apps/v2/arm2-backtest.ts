import type { Sleeve, SleeveSizing, SleeveSpec } from '../../../contracts/index.js';
import { SimulatedClock } from '../../shared/index.js';
import { type BacktestTrial, type SleeveFactory, UK_STOCK_CFD_OPEN } from './backtest.js';
import {
  type BarsSource,
  type CfdCatalogue,
  type CfdCatalogueArchive,
  createAssumedBeforeArchiveRouter,
  createDatedVenueRouter,
  type VenueRouter,
} from './data/index.js';
import { venueOf } from './index.js';
import type { VolTargetSizing } from './risk/index.js';
import {
  ARM2_ENTRY_THRESHOLDS,
  ARM2_SLEEVE_ID,
  ARM2_SLEEVE_SPEC,
  CFD_ENTRY_GATES,
  CFD_SHORT_MAX_BORROW_RATE_PER_YEAR,
  type CfdEntryGate,
  cfdEntryRefusal,
  createArm2Sleeve,
  requireSet,
  ukStockCfdRefusal,
  VOL_TARGET_TRIAL_SLEEVE_ID,
} from './signal/index.js';

export const ARM2_BACKTEST_SPEC: SleeveSpec = { ...ARM2_SLEEVE_SPEC, validation: 'backtest' };

export const VOL_TARGET_TRIAL_CANDIDATE_ID = 'vol-target-sizing';
// David 2026-10-07 (#1860 rulings 1-2): each entry's own realised vol, 25% a year over 20 days
export const VOL_TARGET_TRIAL_SIZING: VolTargetSizing = {
  annualTargetVol: 0.25,
  windowBars: 20,
  sleeveIds: [VOL_TARGET_TRIAL_SLEEVE_ID],
};
// Build defaults David accepted on 2026-10-08 (#1860): in sample 2016-2022 from Alpaca SIP's
// first session, out of sample from 2023 to the day before the 12-month locked holdout as for
// candidates 1-3, the £10,000 paper start capital of 2026-09-30, and CSCV in 16 folds embargoed by
// arm 2's time stop. All but the out-of-sample split are in the trial hash, so changing one after
// a run counts a new trial
export const VOL_TARGET_TRIAL_FROM = '2016-01-04';
export const VOL_TARGET_TRIAL_TO = '2025-09-24';
export const VOL_TARGET_TRIAL_OUT_OF_SAMPLE_FROM = '2023-01-01';
export const VOL_TARGET_TRIAL_START_CAPITAL_GBP = 10_000;
export const VOL_TARGET_TRIAL_FOLDS = 16;
export const VOL_TARGET_TRIAL_EMBARGO = ARM2_SLEEVE_SPEC.sizing.timeStopTradingDays;

export interface Arm2BacktestDeps {
  readonly bars: BarsSource;
  readonly constituents: (tradingDate: string) => readonly string[];
  readonly cfdCatalogues?: CfdCatalogueArchive | undefined;
  readonly cfdEntryGates?: readonly CfdEntryGate[] | undefined;
  readonly ukStocks?: ((tradingDate: string) => readonly string[]) | undefined;
  readonly ukStockCfdOpen?: boolean | undefined;
  readonly assumedBeforeArchive?: CfdCatalogue | undefined;
}

function datedCfdRouter(archive: CfdCatalogueArchive, deps: Arm2BacktestDeps): VenueRouter {
  const gates = deps.cfdEntryGates ?? CFD_ENTRY_GATES;
  const routing = {
    entryRefusal: () => cfdEntryRefusal(gates),
    maxBorrowRatePerYear: CFD_SHORT_MAX_BORROW_RATE_PER_YEAR,
    ukStockRefusal: deps.ukStockCfdOpen === true ? UK_STOCK_CFD_OPEN : ukStockCfdRefusal,
  };
  const today = deps.assumedBeforeArchive;
  return today === undefined
    ? createDatedVenueRouter(archive, routing)
    : createAssumedBeforeArchiveRouter(archive, today, routing);
}

export function arm2BacktestSleeve(
  deps: Arm2BacktestDeps,
  id: string,
  sizing: SleeveSizing = ARM2_BACKTEST_SPEC.sizing,
): SleeveFactory {
  const { bars, constituents, cfdCatalogues, ukStocks } = deps;
  const router = cfdCatalogues === undefined ? undefined : datedCfdRouter(cfdCatalogues, deps);
  const spec: SleeveSpec = { ...ARM2_BACKTEST_SPEC, sizing };
  return (market): Sleeve => {
    // The clock only stamps the technical view, which neither the inputs hash nor sizing reads
    const clock = new SimulatedClock(new Date(0));
    const inner = createArm2Sleeve({
      bars,
      constituents,
      router,
      ukStocks,
      venueFor: venueOf,
      market,
      clock,
      stopAtrMultiple: sizing.stopAtrMultiple,
    });
    return {
      id,
      spec,
      universe: (context) => inner.universe(context),
      decide: async (context, instruments) => {
        const output = await inner.decide(context, instruments);
        return {
          ...output,
          decisions: output.decisions.map((decision) => ({ ...decision, sleeve_id: id })),
        };
      },
    };
  };
}

export interface VolTargetTrialArms {
  readonly trial: BacktestTrial;
  readonly baseline: BacktestTrial;
}

export function volTargetTrialArms(deps: Arm2BacktestDeps): VolTargetTrialArms {
  return {
    trial: {
      config: {
        entries: ARM2_SLEEVE_ID,
        arm2_entry_thresholds: requireSet(ARM2_ENTRY_THRESHOLDS),
      },
      sleeve: arm2BacktestSleeve(deps, VOL_TARGET_TRIAL_SLEEVE_ID),
    },
    baseline: {
      config: { benchmark: ARM2_SLEEVE_ID },
      sleeve: arm2BacktestSleeve(deps, ARM2_SLEEVE_ID),
    },
  };
}
