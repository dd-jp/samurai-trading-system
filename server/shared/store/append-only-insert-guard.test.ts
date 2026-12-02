import type BetterSqlite3 from 'better-sqlite3';
import { openSharedStore } from './open-shared-store.js';

interface Attack {
  readonly name: string;
  readonly sql: string;
  readonly outcome: 'refused' | 'ignored';
}

interface Case {
  readonly table: string;
  readonly seed: string;
  readonly attacks: readonly Attack[];
}

const SIGNAL_COLUMNS = `signal_id, payload_digest, symbol, entry_low, entry_high, entry_is_zone,
  targets, stop, received_at, session, process_after, payload`;

const CASH_ANCHOR_COLUMNS = `anchor_row_id, venue, kind, currency, amount_quote, fill_seq,
  reference, trading_date, recorded_at, broker_mode`;

const OUTCOME_COLUMNS = `outcome_id, decision_id, book_id, sleeve_id, instrument, venue, direction,
  decision_date, entry_client_order_id, exit_client_order_id, exit_leg, exit_reason, entry_date,
  exit_date, holding_days, entry_qty, exit_qty, entry_price_gbp, exit_price_gbp, fees_gbp,
  carry_gbp, realised_pnl_gbp, trade_return, benchmark_symbol, benchmark_return, excess_return,
  settled_at, schema_version`;

const FILL_COLUMNS = `fill_seq, fill_id, client_order_id, book_id, trading_date, instrument, venue, leg,
  side, qty, price_gbp, fee_gbp, recorded_at, broker_mode`;

const CASES: readonly Case[] = [
  {
    table: 'v2_canary_runs',
    seed: `INSERT INTO v2_canary_runs (run_id, candidate, candidate_hash, kind, seed, result, recorded_at)
      VALUES (1, 'c', 'h', 'shift', NULL, '{"survives":false}', '2026-10-07T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same run_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_canary_runs (run_id, candidate, candidate_hash, kind, seed, result, recorded_at)
          VALUES (1, 'c', 'h', 'shift', NULL, '{"survives":true}', '2026-10-07T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_cfd_catalogue_snapshots',
    seed: `INSERT INTO v2_cfd_catalogue_snapshots (as_of, body, recorded_at)
      VALUES ('2026-10-12', X'7B7D', '2026-10-12T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same as_of',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_cfd_catalogue_snapshots (as_of, body, recorded_at)
          VALUES ('2026-10-12', X'5B5D', '2026-10-12T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_cash_anchors',
    seed: `INSERT INTO v2_cash_anchors (${CASH_ANCHOR_COLUMNS})
      VALUES (1, 'alpaca', 'anchor', 'USD', 12000, 7, 'go-live', '2026-10-01', '2026-10-01T07:00:00.000Z', 'live')`,
    attacks: [
      {
        name: 'same anchor_row_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_cash_anchors (${CASH_ANCHOR_COLUMNS})
          VALUES (1, 'alpaca', 'deposit', 'USD', 500, NULL, 'wire-1', '2026-10-02', '2026-10-02T07:00:00.000Z', NULL)`,
      },
      {
        name: 'a second anchor for the venue',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_cash_anchors (venue, kind, currency, amount_quote, fill_seq, reference, trading_date, recorded_at, broker_mode)
          VALUES ('alpaca', 'anchor', 'USD', 1, 9, 'go-live-again', '2026-10-02', '2026-10-02T07:00:00.000Z', 'live')`,
      },
      {
        name: 'the same reference under a new id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_cash_anchors (venue, kind, currency, amount_quote, fill_seq, reference, trading_date, recorded_at)
          VALUES ('alpaca', 'deposit', 'USD', 5, NULL, 'go-live', '2026-10-02', '2026-10-02T07:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_fills',
    seed: `INSERT INTO v2_orders (client_order_id, book_id, trading_date, instrument, venue, leg, side,
        dry_run, outcome, payload, recorded_at)
      VALUES ('o-1', 'debate/primary', '2026-10-01', 'AAPL', 'alpaca', 'entry', 'buy', 0, 'submitted', '{}', 't');
      INSERT INTO v2_fills (${FILL_COLUMNS})
      VALUES (3, 'f-1', 'o-1', 'debate/primary', '2026-10-01', 'AAPL', 'alpaca', 'entry', 'buy', 1, 100, 0, 't', 'live')`,
    attacks: [
      {
        name: 'same fill_seq under a new fill_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_fills (${FILL_COLUMNS})
          VALUES (3, 'f-2', 'o-1', 'debate/primary', '2026-10-01', 'AAPL', 'alpaca', 'entry', 'sell', 9, 1, 0, 't', 'paper')`,
      },
      {
        name: 'same fill_id under a new fill_seq',
        outcome: 'ignored',
        sql: `INSERT OR REPLACE INTO v2_fills (${FILL_COLUMNS})
          VALUES (4, 'f-1', 'o-1', 'debate/primary', '2026-10-01', 'AAPL', 'alpaca', 'entry', 'sell', 9, 1, 0, 't', 'paper')`,
      },
    ],
  },
  {
    table: 'v2_fill_reads',
    seed: `INSERT INTO v2_fill_reads (read_id, run_id, trading_date, client_order_id, filled_qty, error, recorded_at)
      VALUES (1, 'run-1', '2026-10-01', 'entry', 4, NULL, '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same read_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_fill_reads (read_id, run_id, trading_date, client_order_id, filled_qty, error, recorded_at)
          VALUES (1, 'run-1', '2026-10-01', 'entry', 0, NULL, '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_fill_sweeps',
    seed: `INSERT INTO v2_fill_sweeps (sweep_id, run_id, trading_date, first_fill_seq, last_fill_seq, order_rowid, book_day_rowid, recorded_at)
      VALUES (1, 'run-1', '2026-10-01', 0, 3, 0, 0, '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same sweep_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_fill_sweeps (sweep_id, run_id, trading_date, first_fill_seq, last_fill_seq, order_rowid, book_day_rowid, recorded_at)
          VALUES (1, 'run-1', '2026-10-01', 0, 9, 0, 0, '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_reconciles',
    seed: `INSERT INTO v2_reconciles (reconcile_id, trading_date, venue, source, status, book_ids, diffs, detail, recorded_at)
      VALUES (1, '2026-10-01', 'alpaca', 'broker', 'mismatch', '[]', '[]', 'original', '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same reconcile_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_reconciles (reconcile_id, trading_date, venue, source, status, book_ids, diffs, detail, recorded_at)
          VALUES (1, '2026-10-01', 'alpaca', 'broker', 'clean', '[]', '[]', 'rewritten', '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_news',
    seed: `INSERT INTO v2_news (news_id, trading_date, symbol, provider, status, reason, requested, found, headlines, fetched_at)
      VALUES (1, '2026-10-01', 'AAPL', 'marketaux', 'ok', 'original', 1, 1, '[]', '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same news_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_news (news_id, trading_date, symbol, provider, status, reason, requested, found, headlines, fetched_at)
          VALUES (1, '2026-10-01', 'AAPL', 'marketaux', 'no_news', 'rewritten', 1, 0, '[]', '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_split_reads',
    seed: `INSERT INTO v2_split_reads (read_id, trading_date, source, symbol, from_date, to_date, as_of, status, reason, splits, fetched_at)
      VALUES (1, '2026-10-01', 'eodhd', 'AAPL.US', '2026-09-01', '2026-10-01', '2026-10-01', 'ok', '', '[]', '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same read_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_split_reads (read_id, trading_date, source, symbol, from_date, to_date, as_of, status, reason, splits, fetched_at)
          VALUES (1, '2026-10-01', 'eodhd', 'AAPL.US', '2026-09-01', '2026-10-01', '2026-10-01', 'ok', '', '[{"date":"2026-09-02","ratio":2}]', '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_split_checks',
    seed: `INSERT INTO v2_split_checks (check_id, trading_date, instrument, exchange, after_date, through_date, verdict, reason, ratio, recorded_at)
      VALUES (1, '2026-10-01', 'AAPL', 'US', '2026-09-01', '2026-09-30', 'block', 'eodhd_uncovered', 1, '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same check_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_split_checks (check_id, trading_date, instrument, exchange, after_date, through_date, verdict, reason, ratio, recorded_at)
          VALUES (1, '2026-10-01', 'AAPL', 'US', '2026-09-01', '2026-09-30', 'agree', 'agree', 1, '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_split_clears',
    seed: `INSERT INTO v2_split_clears (clear_id, instrument, exchange, reason, cleared_at)
      VALUES (1, 'AAPL', 'US', 'original', '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same clear_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_split_clears (clear_id, instrument, exchange, reason, cleared_at)
          VALUES (1, 'MSFT', 'US', 'rewritten', '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_controls',
    seed: `INSERT INTO v2_controls (control_id, action, reason, source, idempotency_key, set_at)
      VALUES (1, 'halt', 'original', 'test', 'key-original', '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same control_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_controls (control_id, action, reason, source, idempotency_key, set_at)
          VALUES (1, 'resume', 'rewritten', 'test', 'key-other', '2026-10-01T08:00:00.000Z')`,
      },
      {
        name: 'same idempotency_key under a new id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_controls (action, reason, source, idempotency_key, set_at)
          VALUES ('resume', 'rewritten', 'test', 'key-original', '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_commands',
    seed: `INSERT INTO v2_commands (command_id, update_id, chat_id, command, outcome, detail, sent_at, handled_at)
      VALUES (1, 10, 'c', '/status', 'answered', 'original', '2026-10-01T07:00:00.000Z', '2026-10-01T07:00:01.000Z')`,
    attacks: [
      {
        name: 'same command_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_commands (command_id, update_id, chat_id, command, outcome, detail, sent_at, handled_at)
          VALUES (1, 11, 'c', '/status', 'noop', 'rewritten', '2026-10-01T08:00:00.000Z', '2026-10-01T08:00:01.000Z')`,
      },
      {
        name: 'same update_id under a new id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_commands (update_id, chat_id, command, outcome, detail, sent_at, handled_at)
          VALUES (10, 'c', '/status', 'noop', 'rewritten', '2026-10-01T08:00:00.000Z', '2026-10-01T08:00:01.000Z')`,
      },
    ],
  },
  {
    table: 'v2_signals',
    seed: `INSERT INTO v2_signals (${SIGNAL_COLUMNS})
      VALUES ('s1', 'digest-1', 'AAPL', 100, 101, 0, '[]', 95, '2026-10-01T07:00:00.000Z', 'in_session', '2026-10-01T07:00:00.000Z', 'original')`,
    attacks: [
      {
        name: 'same signal_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_signals (${SIGNAL_COLUMNS})
          VALUES ('s1', 'digest-2', 'AAPL', 100, 101, 0, '[]', 95, '2026-10-01T08:00:00.000Z', 'in_session', '2026-10-01T08:00:00.000Z', 'rewritten')`,
      },
      {
        name: 'same payload_digest under a new id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_signals (${SIGNAL_COLUMNS})
          VALUES ('s2', 'digest-1', 'AAPL', 100, 101, 0, '[]', 95, '2026-10-01T08:00:00.000Z', 'in_session', '2026-10-01T08:00:00.000Z', 'rewritten')`,
      },
    ],
  },
  {
    table: 'v2_signal_events',
    seed: `INSERT INTO v2_signals (${SIGNAL_COLUMNS})
        VALUES ('s1', 'digest-1', 'AAPL', 100, 101, 0, '[]', 95, '2026-10-01T07:00:00.000Z', 'in_session', '2026-10-01T07:00:00.000Z', 'p');
      INSERT INTO v2_signal_events (event_id, signal_id, status, detail, recorded_at)
        VALUES (1, 's1', 'queued', 'original', '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same event_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_signal_events (event_id, signal_id, status, detail, recorded_at)
          VALUES (1, 's1', 'failed', 'rewritten', '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_signal_vetoes',
    seed: `INSERT INTO v2_signals (${SIGNAL_COLUMNS})
        VALUES ('s1', 'digest-1', 'AAPL', 100, 101, 0, '[]', 95, '2026-10-01T07:00:00.000Z', 'in_session', '2026-10-01T07:00:00.000Z', 'p');
      INSERT INTO v2_signal_vetoes (signal_id, kind, reason, recorded_at)
        VALUES ('s1', 'veto', 'original', '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same signal_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_signal_vetoes (signal_id, kind, reason, recorded_at)
          VALUES ('s1', 'pass', 'rewritten', '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_signal_veto_claims',
    seed: `INSERT INTO v2_signals (${SIGNAL_COLUMNS})
        VALUES ('s1', 'digest-1', 'AAPL', 100, 101, 0, '[]', 95, '2026-10-01T07:00:00.000Z', 'in_session', '2026-10-01T07:00:00.000Z', 'p');
      INSERT INTO v2_signal_veto_claims (signal_id, attempt, claimed_at)
        VALUES ('s1', 1, '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same signal_id and attempt',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_signal_veto_claims (signal_id, attempt, claimed_at)
          VALUES ('s1', 1, '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_signal_veto_retry_verdicts',
    seed: `INSERT INTO v2_signals (${SIGNAL_COLUMNS})
        VALUES ('s1', 'digest-1', 'AAPL', 100, 101, 0, '[]', 95, '2026-10-01T07:00:00.000Z', 'in_session', '2026-10-01T07:00:00.000Z', 'p');
      INSERT INTO v2_signal_vetoes (signal_id, kind, reason, recorded_at)
        VALUES ('s1', 'unavailable', 'llm_call_failed: 503', '2026-10-01T07:00:00.000Z');
      INSERT INTO v2_signal_veto_claims (signal_id, attempt, claimed_at)
        VALUES ('s1', 2, '2026-10-01T07:00:30.000Z');
      INSERT INTO v2_signal_veto_retry_verdicts (signal_id, kind, reason, recorded_at)
        VALUES ('s1', 'veto', 'original', '2026-10-01T07:00:31.000Z')`,
    attacks: [
      {
        name: 'same signal_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_signal_veto_retry_verdicts (signal_id, kind, reason, recorded_at)
          VALUES ('s1', 'pass', 'rewritten', '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_trials',
    seed: `INSERT INTO v2_trials (trial, candidate, config_hash, config, source, recorded_at)
      VALUES (1, 'trend', 'hash-1', '{}', 'original', '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same trial number',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_trials (trial, candidate, config_hash, config, source, recorded_at)
          VALUES (1, 'trend', 'hash-2', '{}', 'rewritten', '2026-10-01T08:00:00.000Z')`,
      },
      {
        name: 'same config_hash under the next trial number',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_trials (trial, candidate, config_hash, config, source, recorded_at)
          VALUES (2, 'trend', 'hash-1', '{}', 'rewritten', '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_trial_chain',
    seed: `INSERT INTO v2_trials (trial, candidate, config_hash, config, source, recorded_at)
        VALUES (1, 'trend', 'hash-1', '{}', 'original', '2026-10-01T07:00:00.000Z');
      INSERT INTO v2_trial_chain (trial, link) VALUES (1, '${'a'.repeat(64)}')`,
    attacks: [
      {
        name: 'same trial',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_trial_chain (trial, link) VALUES (1, '${'b'.repeat(64)}')`,
      },
    ],
  },
  {
    table: 'v2_faults',
    seed: `INSERT INTO v2_faults (fault_id, kind, trading_date, code, detail, recorded_at)
      VALUES (1, 'stale_bar', '2026-10-01', 'CODE', 'original', '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same fault_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_faults (fault_id, kind, trading_date, code, detail, recorded_at)
          VALUES (1, 'missed_stop', '2026-10-01', 'CODE', 'rewritten', '2026-10-01T08:00:00.000Z')`,
      },
      {
        name: 'same fault tuple under a new id',
        outcome: 'ignored',
        sql: `INSERT OR REPLACE INTO v2_faults (kind, trading_date, code, detail, recorded_at)
          VALUES ('stale_bar', '2026-10-01', 'CODE', 'original', '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_capital_config',
    seed: `INSERT INTO v2_capital_config (year, effective_from, start_capital_gbp, loss_cap_gbp, recorded_at)
      VALUES (2026, '2026-01-01', 10000, 1500, '2026-01-01T00:00:00.000Z')`,
    attacks: [
      {
        name: 'same year and effective_from',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_capital_config (year, effective_from, start_capital_gbp, loss_cap_gbp, recorded_at)
          VALUES (2026, '2026-01-01', 10000, 1000, '2026-06-01T00:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_heartbeat_pings',
    seed: `INSERT INTO v2_heartbeat_pings (ping_id, outcome, pinged_at) VALUES (1, 'success', '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same ping_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_heartbeat_pings (ping_id, outcome, pinged_at)
          VALUES (1, 'fail', '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_input_digests',
    seed: `INSERT INTO v2_input_digests (digest_id, trading_date, input, name, sha256, first_bar_date, last_bar_date, row_count, recorded_at)
      VALUES (1, '2026-10-01', 'bars', 'UP', 'aaa', '2026-01-01', '2026-09-30', 10, '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same digest_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_input_digests (digest_id, trading_date, input, name, sha256, first_bar_date, last_bar_date, row_count, recorded_at)
          VALUES (1, '2026-10-01', 'bars', 'UPX', 'bbb', '2026-01-01', '2026-09-30', 10, '2026-10-01T08:00:00.000Z')`,
      },
      {
        name: 'same trading_date, input and name under a new id',
        outcome: 'ignored',
        sql: `INSERT OR REPLACE INTO v2_input_digests (trading_date, input, name, sha256, first_bar_date, last_bar_date, row_count, recorded_at)
          VALUES ('2026-10-01', 'bars', 'UP', 'bbb', '2026-01-01', '2026-09-30', 10, '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_splits',
    seed: `INSERT INTO v2_splits (instrument, venue, split_date, ratio, trading_date, recorded_at)
      VALUES ('NVDA', 'alpaca', '2026-09-30', 4, '2026-10-01', '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same instrument, venue and split date',
        outcome: 'ignored',
        sql: `INSERT OR REPLACE INTO v2_splits (instrument, venue, split_date, ratio, trading_date, recorded_at)
          VALUES ('NVDA', 'alpaca', '2026-09-30', 10, '2026-10-02', '2026-10-02T07:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_cash_in_lieu',
    seed: `INSERT INTO v2_cash_in_lieu (venue, activity_id, instrument, activity_date, qty,
        amount_native, currency, status, fx_quote_per_gbp, fx_source, trading_date, recorded_at)
      VALUES ('alpaca', 'cil-1', 'NVDA', '2026-10-01', 0.5, 61.2, 'USD', 'executed', 1.25,
        'boe-xudluss:year-start:2026@2025-12-31', '2026-10-01', '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same venue, activity id and status',
        outcome: 'ignored',
        sql: `INSERT OR REPLACE INTO v2_cash_in_lieu (venue, activity_id, instrument, activity_date,
            qty, amount_native, currency, status, fx_quote_per_gbp, fx_source, trading_date,
            recorded_at)
          VALUES ('alpaca', 'cil-1', 'NVDA', '2026-10-01', 0.5, 99, 'USD', 'executed', 1.25,
            'boe-xudluss:year-start:2026@2025-12-31', '2026-10-02', '2026-10-02T07:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_cash_in_lieu_adjustments',
    seed: `INSERT INTO v2_cash_in_lieu_adjustments (adjustment_id, book_id, estimate_fill_id, venue,
        instrument, activity_id, activity_key, amount_native, amount_gbp, fx_quote_per_gbp,
        fx_source, estimate_fill_seq, broker_mode, fills_before, trading_date, recorded_at)
      VALUES (1, 'debate/primary', 'est-1', 'alpaca', 'NVDA', 'cil-1', 'alpaca:cil-1:executed',
        1.2, 0.96, 1.25, 'boe-xudluss:year-start:2026@2025-12-31', 7, 'paper', 0, '2026-10-02',
        '2026-10-02T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same adjustment_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_cash_in_lieu_adjustments (adjustment_id, book_id,
            estimate_fill_id, venue, instrument, activity_id, activity_key, amount_native,
            amount_gbp, fx_quote_per_gbp, fx_source, estimate_fill_seq, broker_mode, fills_before,
            trading_date, recorded_at)
          VALUES (1, 'debate/primary', 'est-2', 'alpaca', 'NVDA', 'cil-2', 'alpaca:cil-2:executed',
            5, 4, 1.25, 'boe-xudluss:year-start:2026@2025-12-31', 8, 'paper', 0, '2026-10-03',
            '2026-10-03T07:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_dividend_reads',
    seed: `INSERT INTO v2_dividend_reads (read_id, purpose, trading_date, symbol, from_date, to_date,
        as_of, status, reason, dividends, fetched_at)
      VALUES (1, 'cycle', '2026-10-01', 'VOD.LSE', '2026-09-01', '2026-09-30', '2026-10-01', 'ok',
        '', '[]', '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same read_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_dividend_reads (read_id, purpose, trading_date, symbol,
            from_date, to_date, as_of, status, reason, dividends, fetched_at)
          VALUES (1, 'cycle', '2026-10-01', 'VOD.LSE', '2026-09-01', '2026-09-30', '2026-10-01',
            'ok', '', '[{"exDate":"2026-09-02","perShare":0.04}]', '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_cfd_dividends',
    seed: `INSERT INTO v2_cfd_dividends (dividend_id, book_id, trading_date, instrument, venue,
        client_order_id, ex_date, qty, per_share_native, withholding, fx_quote_per_gbp, amount_gbp,
        fills_before, recorded_at)
      VALUES (1, 'arm2/technical-only', '2026-10-02', 'VOD_XLON', 'saxo_cfd_gbp', 'o-1',
        '2026-10-01', 100, 0.04, 0, 1, 4, 0, '2026-10-02T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same dividend_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_cfd_dividends (dividend_id, book_id, trading_date,
            instrument, venue, client_order_id, ex_date, qty, per_share_native, withholding,
            fx_quote_per_gbp, amount_gbp, fills_before, recorded_at)
          VALUES (1, 'arm2/technical-only', '2026-10-02', 'VOD_XLON', 'saxo_cfd_gbp', 'o-1',
            '2026-10-01', 100, 0.4, 0, 1, 40, 0, '2026-10-02T07:00:00.000Z')`,
      },
      {
        name: 'same book, instrument and ex-date',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_cfd_dividends (book_id, trading_date, instrument, venue,
            client_order_id, ex_date, qty, per_share_native, withholding, fx_quote_per_gbp,
            amount_gbp, fills_before, recorded_at)
          VALUES ('arm2/technical-only', '2026-10-03', 'VOD_XLON', 'saxo_cfd_gbp', 'o-1',
            '2026-10-01', 100, 0.4, 0, 1, 40, 0, '2026-10-03T07:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_rescales',
    seed: `INSERT INTO v2_rescales (rescale_id, trading_date, book_id, instrument, source, ratio,
        anchor_date, fills_before, qty_before, qty_after, entry_before, entry_after, recorded_at)
      VALUES (1, '2026-10-01', 'debate/primary', 'NVDA', 'detector', 4, '2026-09-30', 0, 10, 40,
        400, 100, '2026-10-01T07:00:00.000Z')`,
    attacks: [
      {
        name: 'same rescale_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_rescales (rescale_id, trading_date, book_id, instrument,
            source, ratio, anchor_date, fills_before, qty_before, qty_after, entry_before,
            entry_after, recorded_at)
          VALUES (1, '2026-10-01', 'debate/primary', 'NVDA', 'detector', 1, '2026-09-30', 0, 10,
            10, 400, 400, '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
  {
    table: 'v2_exposure_reports',
    seed: `INSERT INTO v2_exposure_reports (trading_date, report, recorded_at)
        VALUES ('2026-10-01', '{}', 't');`,
    attacks: [
      {
        name: 'same trading date',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_exposure_reports (trading_date, report, recorded_at)
          VALUES ('2026-10-01', '{"warnings":[]}', 'u')`,
      },
      {
        name: 'same trading date, ignored',
        outcome: 'refused',
        sql: `INSERT OR IGNORE INTO v2_exposure_reports (trading_date, report, recorded_at)
          VALUES ('2026-10-01', '{"warnings":[]}', 'u')`,
      },
    ],
  },
  {
    table: 'v2_lesson_buckets',
    seed: `INSERT INTO v2_lesson_buckets (as_of, bucket, book_id, n, mean_excess, hit_rate, ci_low,
          ci_high, baseline_book_id, baseline_n, baseline_mean_excess, evidence, inputs_hash,
          schema_version)
        VALUES ('2026-11-20', 'all', 'debate/primary', 25, 0.01, 0.5, -0.01, 0.03,
          'arm2/technical-only', 31, 0, '[]', 'h', 1);`,
    attacks: [
      {
        name: 'same as_of, book and bucket',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_lesson_buckets (as_of, bucket, book_id, n, mean_excess,
            hit_rate, ci_low, ci_high, baseline_book_id, baseline_n, baseline_mean_excess,
            evidence, inputs_hash, schema_version)
          VALUES ('2026-11-20', 'all', 'debate/primary', 26, 0.02, 0.5, -0.01, 0.03,
            'arm2/technical-only', 31, 0, '[]', 'h', 1)`,
      },
      {
        name: 'same as_of, book and bucket, ignored',
        outcome: 'refused',
        sql: `INSERT OR IGNORE INTO v2_lesson_buckets (as_of, bucket, book_id, n, mean_excess,
            hit_rate, ci_low, ci_high, baseline_book_id, baseline_n, baseline_mean_excess,
            evidence, inputs_hash, schema_version)
          VALUES ('2026-11-20', 'all', 'debate/primary', 26, 0.02, 0.5, -0.01, 0.03,
            'arm2/technical-only', 31, 0, '[]', 'h', 1)`,
      },
    ],
  },
  {
    table: 'v2_lessons',
    seed: `INSERT INTO v2_lesson_buckets (as_of, bucket, book_id, n, mean_excess, hit_rate, ci_low,
          ci_high, baseline_book_id, baseline_n, baseline_mean_excess, evidence, inputs_hash,
          schema_version)
        VALUES ('2026-11-20', 'all', 'debate/primary', 25, 0.01, 0.5, -0.01, 0.03,
          'arm2/technical-only', 31, 0, '[]', 'h', 1);
      INSERT INTO v2_lessons (as_of, book_id, bucket, claim, model, prompt_hash, inputs_hash,
          trace_id, schema_version)
        VALUES ('2026-11-20', 'debate/primary', 'all', 'c', 'm', 'p', 'h', 't', 1);`,
    attacks: [
      {
        name: 'same as_of, book and bucket',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_lessons (as_of, book_id, bucket, claim, model, prompt_hash,
            inputs_hash, trace_id, schema_version)
          VALUES ('2026-11-20', 'debate/primary', 'all', 'other', 'm', 'p', 'h', 't', 1)`,
      },
      {
        name: 'same as_of, book and bucket, ignored',
        outcome: 'refused',
        sql: `INSERT OR IGNORE INTO v2_lessons (as_of, book_id, bucket, claim, model, prompt_hash,
            inputs_hash, trace_id, schema_version)
          VALUES ('2026-11-20', 'debate/primary', 'all', 'other', 'm', 'p', 'h', 't', 1)`,
      },
    ],
  },
  {
    table: 'v2_retune_runs',
    seed: `INSERT INTO v2_trials (trial, candidate, config_hash, config, source, recorded_at)
        VALUES (1, 'debate-retune', 'h', '{}', 'v2', 't');
      INSERT INTO v2_retune_runs (band, as_of, settled_trades, grid, selected, counted_trial,
          recorded_at)
        VALUES (1, '2026-12-02', 25, '[]', 'arm2-retune-stopAtrMultiple-up', 1, 't');`,
    attacks: [
      {
        name: 'same band',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_retune_runs (band, as_of, settled_trades, grid, selected,
            counted_trial, recorded_at)
          VALUES (1, '2026-12-03', 26, '[]', 'arm2-retune-stopAtrMultiple-down', 1, 't')`,
      },
      {
        name: 'same band, ignored',
        outcome: 'refused',
        sql: `INSERT OR IGNORE INTO v2_retune_runs (band, as_of, settled_trades, grid, selected,
            counted_trial, recorded_at)
          VALUES (1, '2026-12-03', 26, '[]', 'arm2-retune-stopAtrMultiple-down', 1, 't')`,
      },
    ],
  },
  {
    table: 'v2_decision_outcomes',
    seed: `INSERT INTO v2_books (book_id, sleeve_id, variant, start_capital_gbp, cash_gbp, created_at)
        VALUES ('debate/primary', 'debate', 'primary', 1000, 1000, 't');
      INSERT INTO v2_decisions (decision_id, book_id, trading_date, instrument, venue, inputs_hash,
          direction, confidence, action, reason, size_shares, stop_price, payload, recorded_at)
        VALUES ('d-1', 'debate/primary', '2026-10-01', 'AAPL', 'alpaca', 'h', 'long', 0.6, 'enter',
          'r', 1, 90, '{}', 't');
      INSERT INTO v2_decision_outcomes (${OUTCOME_COLUMNS})
        VALUES (1, 'd-1', 'debate/primary', 'debate', 'AAPL', 'alpaca', 'long', '2026-10-01', 'o-1',
          'o-2', 'exit', 'time_stop', '2026-10-02', '2026-10-09', 7, 1, 1, 100, 110, 0, 0, 10, 0.1,
          'SPY', 0.02, 0.08, '2026-10-09', 1)`,
    attacks: [
      {
        name: 'same outcome_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_decision_outcomes (${OUTCOME_COLUMNS})
          VALUES (1, 'd-1', 'debate/primary', 'debate', 'AAPL', 'alpaca', 'long', '2026-10-01',
            'o-1', 'o-3', 'stop', 'stop', '2026-10-02', '2026-10-05', 3, 1, 1, 100, 80, 0, 0, -20,
            -0.2, 'SPY', 0, -0.2, '2026-10-05', 1)`,
      },
      {
        name: 'same book and exit order under a new id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_decision_outcomes (${OUTCOME_COLUMNS})
          VALUES (2, 'd-1', 'debate/primary', 'debate', 'AAPL', 'alpaca', 'long', '2026-10-01',
            'o-1', 'o-2', 'stop', 'stop', '2026-10-02', '2026-10-05', 3, 1, 1, 100, 80, 0, 0, -20,
            -0.2, 'SPY', 0, -0.2, '2026-10-05', 1)`,
      },
    ],
  },
  {
    table: 'v2_flattens',
    seed: `INSERT INTO v2_controls (control_id, action, reason, source, idempotency_key, set_at)
        VALUES (1, 'halt', 'r', 'test', 'key-flatten', '2026-10-01T07:00:00.000Z');
      INSERT INTO v2_flattens (flatten_id, control_id, event, trading_date, outcome, detail, recorded_at)
        VALUES (1, 1, 'finished', '2026-10-01', 'failed', 'original', '2026-10-01T07:01:00.000Z')`,
    attacks: [
      {
        name: 'same flatten_id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_flattens (flatten_id, control_id, event, trading_date, outcome, detail, recorded_at)
          VALUES (1, 1, 'started', '2026-10-01', NULL, 'rewritten', '2026-10-01T08:00:00.000Z')`,
      },
      {
        name: 'same control and event under a new id',
        outcome: 'refused',
        sql: `INSERT OR REPLACE INTO v2_flattens (control_id, event, trading_date, outcome, detail, recorded_at)
          VALUES (1, 'finished', '2026-10-01', 'closed', 'rewritten', '2026-10-01T08:00:00.000Z')`,
      },
    ],
  },
];

function snapshot(db: BetterSqlite3.Database, table: string): unknown[] {
  return db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
}

describe('INSERT OR REPLACE on the append-only v2 tables', () => {
  for (const { table, seed, attacks } of CASES) {
    for (const attack of attacks) {
      it(`${table}: ${attack.name} ${attack.outcome === 'refused' ? 'is refused' : 'is dropped'} and the row survives`, () => {
        const db = openSharedStore(':memory:');
        try {
          db.exec(seed);
          const before = snapshot(db, table);

          if (attack.outcome === 'refused') {
            expect(() => db.exec(attack.sql)).toThrow(/append-only|tightened|contiguous/);
          } else {
            expect(() => db.exec(attack.sql)).not.toThrow();
          }

          expect(snapshot(db, table)).toEqual(before);
        } finally {
          db.close();
        }
      });
    }
  }

  it('covers every v2 table that carries a no-update trigger', () => {
    const db = openSharedStore(':memory:');
    try {
      const guarded = (
        db
          .prepare(
            `SELECT DISTINCT tbl_name AS name FROM sqlite_master
             WHERE type = 'trigger' AND name LIKE 'v2\\_%\\_no\\_update' ESCAPE '\\'`,
          )
          .all() as { name: string }[]
      ).map((row) => row.name);
      const covered = new Set<string>([...CASES.map((c) => c.table), 'v2_decisions']);
      expect(guarded.filter((name) => !covered.has(name))).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('still takes the next row of each table with an auto-assigned id', () => {
    const db = openSharedStore(':memory:');
    try {
      db.exec(
        `INSERT INTO v2_reconciles (trading_date, venue, source, status, book_ids, diffs, detail, recorded_at)
           VALUES ('2026-10-01', 'alpaca', 'broker', 'clean', '[]', '[]', 'a', 't');
         INSERT INTO v2_reconciles (trading_date, venue, source, status, book_ids, diffs, detail, recorded_at)
           VALUES ('2026-10-01', 'alpaca', 'broker', 'clean', '[]', '[]', 'b', 't');
         INSERT INTO v2_faults (kind, trading_date, code, detail, recorded_at)
           VALUES ('stale_bar', '2026-10-01', 'C', 'a', 't');
         INSERT INTO v2_faults (kind, trading_date, code, detail, recorded_at)
           VALUES ('stale_bar', '2026-10-01', 'C', 'b', 't');`,
      );
      expect(db.prepare('SELECT COUNT(*) AS n FROM v2_reconciles').get()).toEqual({ n: 2 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM v2_faults').get()).toEqual({ n: 2 });
    } finally {
      db.close();
    }
  });
});
