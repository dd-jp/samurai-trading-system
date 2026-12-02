import { SystemClock } from '../../shared/index.js';
import { guardedStore, openReadOnlyStore } from '../../shared/store/index.js';
import { setExitCodeWhenInvoked, writeOrFail } from '../../tools/cli-entrypoint.js';
import {
  type BacktestCliOptions,
  constituentsReader,
  type ResearchRun,
  withResearchLedger,
} from './backtest-cli.js';
import { loadCfdCatalogueArchive } from './data/index.js';
import {
  assertDebateRetuneRunReady,
  type RetuneRunReport,
  runDebateRetune,
} from './debate-retune.js';
import { V2_STORE_PATH } from './index.js';
import { DEBATE_RETUNE_RUN_READY, type Parameter } from './signal/index.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const USAGE = 'usage: npm run v2:retune -- <as_of YYYY-MM-DD>';

export interface RetuneCliOptions extends BacktestCliOptions {
  readonly paperStorePath?: string | undefined;
  readonly runReady?: Parameter<boolean> | undefined;
}

function parseAsOf(args: readonly string[]): string {
  const [asOf = ''] = args;
  if (args.length !== 1 || !ISO_DATE.test(asOf)) throw new Error(USAGE);
  return asOf;
}

async function retuneWith(
  run: ResearchRun,
  paperStorePath: string,
  asOf: string,
  today: string,
  runReady: Parameter<boolean>,
): Promise<RetuneRunReport> {
  const { market, bars, halfSpreadBps, options } = run;
  const paper = openReadOnlyStore(paperStorePath);
  try {
    const arms = {
      bars,
      constituents: constituentsReader(options.constituentsPath),
      cfdCatalogues: loadCfdCatalogueArchive(paperStorePath),
    };
    return await runDebateRetune(
      {
        paper,
        research: guardedStore(run.store, 'v2'),
        ledger: run.research.ledger,
        clock: new SystemClock(),
        backtest: { arms, market, halfSpreadBps, logger: options.logger },
      },
      asOf,
      today,
      runReady,
    );
  } finally {
    paper.close();
  }
}

// The lock is checked before any store opens: opening the research store migrates it
export async function retune(
  args: readonly string[],
  today: string,
  options: RetuneCliOptions = {},
): Promise<RetuneRunReport> {
  const runReady = options.runReady ?? DEBATE_RETUNE_RUN_READY;
  assertDebateRetuneRunReady(runReady);
  const asOf = parseAsOf(args);
  const paperStorePath = options.paperStorePath ?? V2_STORE_PATH;
  return withResearchLedger(options, (research) =>
    retuneWith(research, paperStorePath, asOf, today, runReady),
  );
}

export function main(
  argv: readonly string[],
  write: (line: string) => void,
  now: () => Date = () => new Date(),
  options: RetuneCliOptions = {},
): Promise<number> {
  return writeOrFail(write, async () =>
    JSON.stringify(await retune(argv, now().toISOString().slice(0, 10), options), null, 2),
  );
}

await setExitCodeWhenInvoked(import.meta.url, () => main(process.argv.slice(2), console.log));
