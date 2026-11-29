import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Clock } from '../../shared/index.js';
import { SystemClock } from '../../shared/index.js';
import type { StoreHandle } from '../../shared/store/index.js';
import { guardedStore, openSharedStore, toStoredTimestamp } from '../../shared/store/index.js';

export const SESSION_B_TRIALS_PATH = 'data/backtest/momentum/trials.json';

export type TrialConfig = Readonly<Record<string, unknown>>;

export interface TrialRow {
  readonly trial: number;
  readonly candidate: string;
  readonly config_hash: string;
  readonly source: string;
  readonly recorded_at: string;
}

export interface SessionBLedger {
  readonly entries: readonly {
    readonly trial: number;
    readonly config_hash: string;
    readonly config: TrialConfig & { readonly venue: string };
  }[];
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, entry]) => [key, canonical(entry)]),
  );
}

const CHAIN_GENESIS = '';

interface StoredTrial extends TrialRow {
  readonly config: string;
}

function chainLink(previous: string, row: StoredTrial): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        previous,
        row.trial,
        row.candidate,
        row.config_hash,
        row.config,
        row.source,
        row.recorded_at,
      ]),
    )
    .digest('hex');
}

export function trialHash(candidate: string, config: TrialConfig): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical({ candidate, config })))
    .digest('hex')
    .slice(0, 16);
}

export class TrialLedger {
  readonly #db: StoreHandle;

  constructor(
    db: StoreHandle,
    private readonly clock: Clock,
    sessionB: SessionBLedger,
  ) {
    this.#db = guardedStore(db, 'v2');
    this.#db
      .transaction(() => {
        this.#verifyChain();
        if (this.count() === 0) this.#seed(sessionB);
        else this.#assertSeeded(sessionB);
      })
      .immediate();
  }

  count(): number {
    return (this.#db.prepare('SELECT COUNT(*) AS n FROM v2_trials').get() as { n: number }).n;
  }

  list(): readonly TrialRow[] {
    return this.#db
      .prepare(
        'SELECT trial, candidate, config_hash, source, recorded_at FROM v2_trials ORDER BY trial',
      )
      .all() as TrialRow[];
  }

  record(candidate: string, config: TrialConfig): number {
    const hash = trialHash(candidate, config);
    return this.#db
      .transaction(
        () => this.#trialOf(hash) ?? this.#insert(this.count() + 1, candidate, hash, config, 'v2'),
      )
      .immediate();
  }

  chainHead(): string {
    const row = this.#db
      .prepare('SELECT link FROM v2_trial_chain ORDER BY trial DESC LIMIT 1')
      .get() as { link: string } | undefined;
    return row?.link ?? CHAIN_GENESIS;
  }

  linkAt(trial: number): string | undefined {
    const row = this.#db.prepare('SELECT link FROM v2_trial_chain WHERE trial = ?').get(trial) as
      | { link: string }
      | undefined;
    return row?.link;
  }

  #verifyChain(): void {
    const rows = this.#db
      .prepare(
        `SELECT t.trial, t.candidate, t.config_hash, t.config, t.source, t.recorded_at, c.link
         FROM v2_trials t LEFT JOIN v2_trial_chain c USING (trial) ORDER BY t.trial`,
      )
      .all() as (StoredTrial & { link: string | null })[];
    const links = this.#linkCount();
    if (links === 0) {
      this.#linkAll(rows);
      return;
    }
    let head = CHAIN_GENESIS;
    for (const row of rows) {
      head = chainLink(head, row);
      if (row.link !== head) {
        throw new Error(
          `TrialLedger: trial #${row.trial} does not match its chain link; v2_trials was changed outside the ledger`,
        );
      }
    }
    if (links !== rows.length) {
      throw new Error(`TrialLedger: v2_trial_chain holds ${links} links for ${rows.length} trials`);
    }
  }

  #linkAll(rows: readonly StoredTrial[]): void {
    let head = CHAIN_GENESIS;
    for (const row of rows) {
      head = chainLink(head, row);
      this.#link(row.trial, head);
    }
  }

  #linkCount(): number {
    return (this.#db.prepare('SELECT COUNT(*) AS n FROM v2_trial_chain').get() as { n: number }).n;
  }

  #link(trial: number, link: string): void {
    this.#db.prepare('INSERT INTO v2_trial_chain (trial, link) VALUES (?, ?)').run(trial, link);
  }

  #seed(ledger: SessionBLedger): void {
    for (const entry of ledger.entries) {
      this.#insert(
        entry.trial,
        `momentum/${entry.config.venue}`,
        entry.config_hash,
        entry.config,
        'session-b',
      );
    }
  }

  #assertSeeded(ledger: SessionBLedger): void {
    for (const entry of ledger.entries) {
      if (this.#trialOf(entry.config_hash) !== entry.trial) {
        throw new Error(
          `TrialLedger: trial #${entry.trial} is not Session B's ${entry.config_hash}; the ledger must open with Session B's trials`,
        );
      }
    }
  }

  #trialOf(hash: string): number | undefined {
    const row = this.#db.prepare('SELECT trial FROM v2_trials WHERE config_hash = ?').get(hash) as
      | { trial: number }
      | undefined;
    return row?.trial;
  }

  #insert(
    trial: number,
    candidate: string,
    hash: string,
    config: TrialConfig,
    source: string,
  ): number {
    const row: StoredTrial = {
      trial,
      candidate,
      config_hash: hash,
      config: JSON.stringify(canonical(config)),
      source,
      recorded_at: toStoredTimestamp(this.clock.now()),
    };
    this.#db
      .prepare(
        `INSERT INTO v2_trials (trial, candidate, config_hash, config, source, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(row.trial, row.candidate, row.config_hash, row.config, row.source, row.recorded_at);
    this.#link(trial, chainLink(this.chainHead(), row));
    return trial;
  }
}

export interface ChainAnchor {
  readonly trialsCounted: number;
  readonly chainHead: string;
}

// The procedure of #2114: a store that does not extend the head anchored off-store was truncated
// or rewritten
export function anchorMismatch(
  ledger: Pick<TrialLedger, 'count' | 'chainHead' | 'linkAt'>,
  anchor: ChainAnchor,
): string | undefined {
  const counted = ledger.count();
  if (counted < anchor.trialsCounted) {
    return `the store counts ${counted} trials, fewer than the ${anchor.trialsCounted} anchored`;
  }
  const link =
    counted === anchor.trialsCounted ? ledger.chainHead() : ledger.linkAt(anchor.trialsCounted);
  if (link === anchor.chainHead) return undefined;
  return `trial #${anchor.trialsCounted} links to ${link ?? 'nothing'}, not the anchored head ${anchor.chainHead}`;
}

const ANCHOR_ARG = /^(\d+):([0-9a-f]{64})$/;

export function parseAnchor(arg: string): ChainAnchor {
  const match = ANCHOR_ARG.exec(arg);
  if (match === null) {
    throw new Error(`--anchor takes <trials_counted>:<chain_head> from #2114, not ${arg}`);
  }
  return { trialsCounted: Number(match[1]), chainHead: match[2] as string };
}

function anchorFrom(args: readonly string[]): ChainAnchor | undefined {
  const inline = args.find((arg) => arg.startsWith('--anchor='));
  if (inline !== undefined) return parseAnchor(inline.slice('--anchor='.length));
  const at = args.indexOf('--anchor');
  if (at === -1) return undefined;
  return parseAnchor(args[at + 1] ?? '');
}

export function sessionBLedger(path: string = SESSION_B_TRIALS_PATH): SessionBLedger {
  return JSON.parse(readFileSync(path, 'utf8')) as SessionBLedger;
}

// One ledger per machine, outside every checkout: a store under a worktree's data/ would count
// only that worktree's trials and deflate the DSR over too few
export function researchStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.SAMURAI_RESEARCH_STORE ?? join(homedir(), 'samurai-research', 'samurai-v2-research.sqlite')
  );
}

export function main(
  storePath: string = researchStorePath(),
  args: readonly string[] = [],
): number {
  const anchor = anchorFrom(args);
  mkdirSync(dirname(storePath), { recursive: true });
  const db = openSharedStore(storePath);
  try {
    const ledger = new TrialLedger(db, new SystemClock(), sessionBLedger());
    process.stdout.write(
      `${JSON.stringify({ trials_counted: ledger.count(), chain_head: ledger.chainHead(), trials: ledger.list() }, null, 2)}\n`,
    );
    if (anchor === undefined) return 0;
    const mismatch = anchorMismatch(ledger, anchor);
    if (mismatch === undefined) {
      process.stdout.write(
        `anchor ok: the store extends trial #${anchor.trialsCounted}'s anchored head\n`,
      );
      return 0;
    }
    process.stderr.write(
      `anchor FAILED: ${mismatch}; treat the store as tampered, flag it to David on #1747 and record no counted run to it\n`,
    );
    return 1;
  } finally {
    db.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(researchStorePath(), process.argv.slice(2)));
}
