import { randomUUID } from 'node:crypto';
import type {
  Direction,
  LessonsVerdict,
  MarketData,
  Sleeve,
  SleeveAction,
  SleeveContext,
  SleeveDecision,
  SleeveOutput,
  SleeveSpec,
  SleeveUniverse,
  Venue,
} from '../../../../contracts/index.js';
import type {
  AnalystView,
  DebatePersonas,
  DebateResult,
  MediatorAssessment,
  PersonaResponse,
  RoundContext,
  SpendCap,
} from '../../../shared/debate/index.js';
import {
  runBearPersona,
  runBullPersona,
  runDebate,
  runMediatorPersona,
} from '../../../shared/debate/index.js';
import type { Clock, DailyBar, Logger } from '../../../shared/index.js';
import {
  averageTrueRange,
  describeThrownSafely,
  digest,
  trailingReturn,
} from '../../../shared/index.js';
import type { BarsSource, NewsSource, RouteChoice, VenueRouter } from '../data/index.js';
import {
  barsBefore,
  CLOSED_VENUE_ROUTER,
  calendarReferenceFor,
  newsFailureReason,
  sessionsBefore,
  windowCovered,
} from '../data/index.js';
import { inputsHash } from '../journal/index.js';
import { type LessonSource, lessonTags, pickLessons } from '../lesson-select.js';
import { candleFeatures, candleLine } from './candle.js';
import type { LlmPanel } from './llm-panel.js';
import { rotateSeats, seatModels } from './llm-panel.js';
import { type LseUniverseSelection, selectLseUniverse } from './lse-universe.js';
import {
  type Arm2EntryThresholds,
  DEBATE_SLEEVE_ID,
  DEBATE_SLEEVE_SPEC,
  DEBATE_STOP_ATR_MULTIPLE,
  LSE_ETF_ONLY_RESERVED_SLOTS,
  LSE_LIQUIDITY_SCREEN,
  LSE_RESERVED_SLOTS,
  type Parameter,
} from './parameters.js';
import { selectUniverse } from './universe.js';

const DEBATE_MAX_ROUNDS = 1;
const LESSONS_TRACE_SUFFIX = '-lessons';
export const SPEND_CAP_REASON_PREFIX = 'llm_spend_cap:';
export const SMA_LONG_WINDOW = 200;
const TRAILING_SHORT_DAYS = 20;
const TRAILING_LONG_DAYS = 63;
const ATR_WINDOW = 20;
const HASHED_HISTORY_DAYS = SMA_LONG_WINDOW;
const ZERO_THRESHOLDS: Arm2EntryThresholds = { longAbove: 0, shortBelow: 0 };

export interface DebateSleeveDeps {
  readonly panel: LlmPanel;
  readonly bars: BarsSource;
  readonly constituents: (tradingDate: string) => readonly string[];
  readonly venueFor: (symbol: string) => Venue;
  readonly router?: VenueRouter | undefined;
  readonly market: Pick<MarketData, 'gbpUsdAtYearStart'>;
  readonly news: NewsSource;
  readonly clock: Clock;
  readonly logger?: Logger | undefined;
  readonly lseLegRefusal?: string | undefined;
  readonly lessons?: LessonSource | undefined;
  readonly lessonsCap?: SpendCap | undefined;
}

export interface TechnicalRead {
  readonly price: number;
  readonly close: number;
  readonly sma: number | undefined;
  readonly r63: number | undefined;
  readonly atr: number | undefined;
  readonly view: AnalystView;
}

function simpleMovingAverage(bars: readonly DailyBar[], window: number): number | undefined {
  if (bars.length < window) return undefined;
  let total = 0;
  for (const bar of bars.slice(-window)) total += bar.close;
  return total / window;
}

export function directionFrom(
  close: number,
  sma: number | undefined,
  r63: number | undefined,
  thresholds: Arm2EntryThresholds = ZERO_THRESHOLDS,
): Direction {
  if (sma === undefined || r63 === undefined) return 'neutral';
  if (close > sma && r63 > thresholds.longAbove) return 'bullish';
  if (close < sma && r63 < thresholds.shortBelow) return 'bearish';
  return 'neutral';
}

export function technicalRead(
  history: readonly DailyBar[],
  traceId: string,
  now: Date,
): TechnicalRead | undefined {
  const last = history.at(-1);
  if (last === undefined) return undefined;
  const closeAt = (index: number) => history[index]?.close;
  const decisionIndex = history.length - 1;
  const r20 = trailingReturn(closeAt, decisionIndex, {
    lookbackDays: TRAILING_SHORT_DAYS,
    skipDays: 0,
  });
  const r63 = trailingReturn(closeAt, decisionIndex, {
    lookbackDays: TRAILING_LONG_DAYS,
    skipDays: 0,
  });
  const sma = simpleMovingAverage(history, SMA_LONG_WINDOW);
  const atr = averageTrueRange(history, decisionIndex, ATR_WINDOW);
  const direction = directionFrom(last.close, sma, r63);
  const format = (value: number | undefined) =>
    value === undefined ? 'n/a' : `${(value * 100).toFixed(2)}%`;
  return {
    price: last.rawClose,
    close: last.close,
    sma,
    r63,
    atr: atr === undefined ? undefined : (atr * last.rawClose) / last.close,
    view: {
      trace_id: traceId,
      analyst_id: 'technical',
      analyst_type: 'technical',
      direction,
      confidence: direction === 'neutral' ? 0.5 : 0.6,
      key_points: [
        `close ${last.close.toFixed(2)} vs 200-day SMA ${sma === undefined ? 'n/a' : sma.toFixed(2)}`,
        `20-day return ${format(r20)}`,
        `63-day return ${format(r63)}`,
        `20-day ATR ${atr === undefined ? 'n/a' : atr.toFixed(4)}`,
        candleLine(candleFeatures(last)),
      ],
      timestamp: now,
    },
  };
}

export const JUDGE_CONFIDENCE_BY_AGREEING_DEBATERS = [0.5, 0.75, 1] as const;

function judgeConfidence(bull: PersonaResponse, bear: PersonaResponse, judge: Direction): number {
  const agreeing = [bull.stance, bear.stance].filter((stance) => stance === judge).length;
  return JUDGE_CONFIDENCE_BY_AGREEING_DEBATERS[agreeing] ?? 0.5;
}

export const NO_HEADLINES_KEY_POINT = 'no per-name headlines in the window';

export function newsView(headlines: readonly string[], traceId: string, now: Date): AnalystView {
  return {
    trace_id: traceId,
    analyst_id: 'news',
    analyst_type: 'news',
    direction: 'neutral',
    confidence: 0.5,
    key_points: headlines.length === 0 ? [NO_HEADLINES_KEY_POINT] : [...headlines],
    timestamp: now,
  };
}

interface Sides {
  bull?: PersonaResponse;
  bear?: PersonaResponse;
}

function buildPersonas(
  panel: LlmPanel,
  tradingDate: string,
  traceId: string,
  debateId: string,
  clock: Clock,
  sides: Sides,
): DebatePersonas {
  const rotation = rotateSeats(tradingDate);
  const bullClient = panel.debaters[rotation.bull];
  const bearClient = panel.debaters[rotation.bear];
  let lastBull: PersonaResponse | undefined;
  let lastBear: PersonaResponse | undefined;
  const input = (context: RoundContext) => ({
    trace_id: traceId,
    debate_id: debateId,
    analyst_views: context.views,
    signal: context.signal,
  });
  return {
    clock,
    bull: {
      async argue(context) {
        lastBull = await runBullPersona(bullClient, input(context));
        sides.bull = lastBull;
        return { persona: 'bull', round: context.round, argument: lastBull.rationale };
      },
    },
    bear: {
      async argue(context) {
        lastBear = await runBearPersona(bearClient, input(context));
        sides.bear = lastBear;
        return { persona: 'bear', round: context.round, argument: lastBear.rationale };
      },
    },
    mediator: {
      async assess(context): Promise<MediatorAssessment> {
        if (lastBull === undefined || lastBear === undefined) {
          throw new Error('debate-sleeve: judge asked to assess before both debaters argued');
        }
        const verdict = await runMediatorPersona(panel.judge, {
          ...input(context),
          bullResponse: lastBull,
          bearResponse: lastBear,
        });
        return {
          converged: verdict.converged,
          synthesis: {
            synthesis: verdict.rationale,
            position: `${verdict.stance}: ${verdict.rationale}`,
            confidence: judgeConfidence(lastBull, lastBear, verdict.stance),
            direction: verdict.stance,
            disagreement_summary:
              lastBull.stance === lastBear.stance ? '' : 'bull and bear disagree on direction',
            open_items: [],
          },
          stances: context.views.map((view) => ({
            analyst_id: view.analyst_id,
            stance: view.direction,
          })),
        };
      },
    },
  };
}

export type SideRoute = (side: 'long' | 'short') => RouteChoice;

export function sideRoute(
  router: VenueRouter | undefined,
  symbol: string,
  home: Venue,
  tradingDate: string,
): SideRoute {
  return (side) => (router ?? CLOSED_VENUE_ROUTER).route(symbol, home, side, tradingDate);
}

function routedEntry(
  side: 'long' | 'short',
  source: string,
  home: Venue,
  route: SideRoute,
): Pick<SleeveDecision, 'action' | 'reason' | 'venue'> {
  const choice = route(side);
  if ('refusal' in choice) {
    return { action: 'skip', reason: `${side}_unavailable:${choice.refusal}`, venue: home };
  }
  return side === 'long'
    ? { action: 'enter_long', reason: `${source} bullish`, venue: choice.venue }
    : { action: 'enter_short', reason: `${source} bearish`, venue: choice.venue };
}

// `source` names the direction's origin in the journalled reason ('judge' vs 'technical'),
// so a skimmed v2_decisions row never reads as debate output for an arm 2 decision or vice versa
export function actionFor(
  direction: Direction,
  source: string,
  home: Venue,
  route: SideRoute,
): Pick<SleeveDecision, 'action' | 'reason' | 'venue'> {
  switch (direction) {
    case 'bullish':
      return routedEntry('long', source, home, route);
    case 'bearish':
      return routedEntry('short', source, home, route);
    default:
      return { action: 'none', reason: `${source} neutral`, venue: home };
  }
}

export function stopFor(
  action: SleeveAction,
  read: TechnicalRead,
  atrMultiple: number = DEBATE_STOP_ATR_MULTIPLE,
): number | undefined {
  if (read.atr === undefined) return undefined;
  if (action === 'enter_long') return read.price - atrMultiple * read.atr;
  if (action === 'enter_short') return read.price + atrMultiple * read.atr;
  return undefined;
}

function decisionFrom(
  symbol: string,
  venue: Venue,
  read: TechnicalRead,
  hash: string,
  result: DebateResult,
  headlines: number,
  route: SideRoute,
): SleeveDecision {
  const routed = actionFor(result.direction, 'judge', venue, route);
  const { action, reason } = routed;
  const stop = stopFor(action, read);
  return {
    sleeve_id: DEBATE_SLEEVE_ID,
    instrument: symbol,
    venue: routed.venue,
    direction: result.direction,
    confidence: result.confidence,
    action,
    reason,
    price: read.price,
    atr: read.atr,
    stop_price: stop,
    inputs_hash: hash,
    debate_id: result.debate_id,
    payload: {
      synthesis: result.synthesis,
      rounds: result.rounds_completed,
      converged: result.converged,
      technical: read.view.key_points,
      headlines,
      disagreement: result.disagreement_summary,
    },
  };
}

export function skipped(
  sleeveId: string,
  symbol: string,
  venue: Venue,
  read: TechnicalRead | undefined,
  hash: string,
  reason: string,
): SleeveDecision {
  return {
    sleeve_id: sleeveId,
    instrument: symbol,
    venue,
    direction: 'neutral',
    confidence: 0,
    action: 'skip',
    reason,
    price: read?.price ?? 0,
    atr: read?.atr,
    stop_price: undefined,
    inputs_hash: hash,
    debate_id: undefined,
    payload: {},
  };
}

export type TechnicalOutcome =
  | {
      readonly ok: true;
      readonly venue: Venue;
      readonly read: TechnicalRead;
      readonly history: readonly DailyBar[];
    }
  | {
      readonly ok: false;
      readonly venue: Venue;
      readonly read: TechnicalRead | undefined;
      readonly reason: string;
    };

// The 200-session coverage check runs before any caller branches on the read (postmortem §2)
export function resolveTechnical(
  bars: BarsSource,
  venueFor: (symbol: string) => Venue,
  symbol: string,
  tradingDate: string,
  now: Date,
): TechnicalOutcome {
  const venue = venueFor(symbol);
  const series = bars.load(symbol);
  const history = series === undefined ? [] : barsBefore(series, tradingDate);
  const traceId = `v2-${tradingDate}-${symbol}`;
  const read = technicalRead(history, traceId, now);
  if (read === undefined) return { ok: false, venue, read: undefined, reason: 'no_bars' };
  const sessions = sessionsBefore(bars, tradingDate, calendarReferenceFor(venue));
  if (!windowCovered(history, sessions, SMA_LONG_WINDOW)) {
    return { ok: false, venue, read, reason: 'window_coverage' };
  }
  return { ok: true, venue, read, history };
}

type PoolDeps = Pick<TechnicalSleeveDeps, 'bars' | 'constituents' | 'lseLegRefusal' | 'ukStocks'>;

export function pooledUniverse(
  deps: PoolDeps,
  tradingDate: string,
  lseScreen: Parameter<number> = LSE_LIQUIDITY_SCREEN,
): { readonly pooled: readonly string[]; readonly lse: LseUniverseSelection } {
  const lse = selectLseUniverse(deps.bars, tradingDate, lseScreen);
  const saxoLines =
    deps.lseLegRefusal === undefined
      ? [...lse.instruments, ...(deps.ukStocks?.(tradingDate) ?? [])]
      : [];
  return { pooled: [...deps.constituents(tradingDate), ...saxoLines], lse };
}

export function buildUniverse(
  deps: TechnicalSleeveDeps,
  tradingDate: string,
  lseScreen: Parameter<number> = LSE_LIQUIDITY_SCREEN,
): SleeveUniverse {
  const { pooled, lse } = pooledUniverse(deps, tradingDate, lseScreen);
  const slots = deps.ukStocks === undefined ? LSE_ETF_ONLY_RESERVED_SLOTS : LSE_RESERVED_SLOTS;
  const selection = selectUniverse(pooled, { ...deps, tradingDate }, slots);
  return {
    instruments: [...selection.liquidity, ...selection.movers],
    refusals: [...selection.refusals, ...lse.refusals].map((refusal) => ({
      scope: 'universe',
      parameter: refusal.parameter,
      ticket: refusal.ticket,
      message: refusal.message,
    })),
  };
}

type HeadlinesOutcome = { readonly headlines: readonly string[] } | { readonly failure: string };

async function fetchHeadlines(
  deps: DebateSleeveDeps,
  symbol: string,
  tradingDate: string,
): Promise<HeadlinesOutcome> {
  try {
    return { headlines: await deps.news.headlines(symbol, tradingDate, deps.clock.now()) };
  } catch (error) {
    return { failure: `news_error:${newsFailureReason(error)}` };
  }
}

interface DebateRequest {
  readonly symbol: string;
  readonly venue: Venue;
  readonly read: TechnicalRead;
  readonly hash: string;
  readonly views: AnalystView[];
  readonly headlines: number;
  readonly traceId: string;
  readonly tradingDate: string;
  readonly route: SideRoute;
}

async function debateDecision(
  deps: DebateSleeveDeps,
  input: DebateRequest,
): Promise<SleeveDecision> {
  const { symbol, venue, read, hash, traceId, tradingDate } = input;
  const debateId = randomUUID();
  const sides: Sides = {};
  try {
    const result = await runDebate(
      {
        views: input.views,
        instrument: symbol,
        bar: new Date(`${tradingDate}T00:00:00.000Z`),
      },
      buildPersonas(deps.panel, tradingDate, traceId, debateId, deps.clock, sides),
      { maxRounds: DEBATE_MAX_ROUNDS },
    );
    const decision = decisionFrom(symbol, venue, read, hash, result, input.headlines, input.route);
    return await withLessons(deps, input, { debateId, sides, result }, decision);
  } catch (error) {
    deps.logger?.log({
      trace_id: traceId,
      stage: 'v2',
      level: 'warn',
      event: 'v2_debate_failed',
      message: `debate for ${symbol} failed: ${describeThrownSafely(error)}`,
      payload: { symbol, debate_id: debateId },
    });
    return skipped(
      DEBATE_SLEEVE_ID,
      symbol,
      venue,
      read,
      hash,
      `llm_error:${describeThrownSafely(error)}`,
    );
  }
}

function verdictOf(decision: SleeveDecision, lessons: Record<string, unknown>): LessonsVerdict {
  return {
    venue: decision.venue,
    direction: decision.direction,
    confidence: decision.confidence,
    action: decision.action,
    reason: decision.reason,
    stop_price: decision.stop_price,
    inputs_hash: decision.inputs_hash,
    payload: { ...decision.payload, ...lessons },
  };
}

function routeVenues(input: DebateRequest): Venue[] {
  const venues = new Set<Venue>([input.venue]);
  for (const side of ['long', 'short'] as const) {
    const choice = input.route(side);
    if ('venue' in choice) venues.add(choice.venue);
  }
  return [...venues];
}

interface Debated {
  readonly debateId: string;
  readonly sides: Sides;
  readonly result: DebateResult;
}

function lessonsFor(deps: DebateSleeveDeps, input: DebateRequest) {
  const stored = deps.lessons?.(input.tradingDate, input.symbol);
  if (stored === undefined) return undefined;
  const lessons = pickLessons(stored.candidates, lessonTags(routeVenues(input), input.headlines));
  if (lessons.length === 0 || deps.lessonsCap?.check(input.symbol).admitted !== true) {
    return undefined;
  }
  return { lessons_as_of: stored.asOf, lessons };
}

// #2148 (doc 66 G11 ruling 8): only the judge sees lessons, so the lessons book re-judges the
// same bull and bear responses; the debaters are not called again
async function withLessons(
  deps: DebateSleeveDeps,
  input: DebateRequest,
  debated: Debated,
  decision: SleeveDecision,
): Promise<SleeveDecision> {
  const { bull, bear } = debated.sides;
  const picked = lessonsFor(deps, input);
  if (picked === undefined || bull === undefined || bear === undefined) return decision;
  const { symbol, venue, read } = input;
  const hash = digest({ inputs: input.hash, ...picked });
  try {
    const verdict = await runMediatorPersona(deps.panel.judge, {
      trace_id: `${input.traceId}${LESSONS_TRACE_SUFFIX}`,
      debate_id: debated.debateId,
      analyst_views: input.views,
      bullResponse: bull,
      bearResponse: bear,
      lessons: picked.lessons,
    });
    const judged: DebateResult = {
      ...debated.result,
      direction: verdict.stance,
      confidence: judgeConfidence(bull, bear, verdict.stance),
      synthesis: verdict.rationale,
      converged: verdict.converged,
    };
    const lessons = decisionFrom(symbol, venue, read, hash, judged, input.headlines, input.route);
    return { ...decision, lessons: verdictOf(lessons, picked) };
  } catch (error) {
    deps.logger?.log({
      trace_id: input.traceId,
      stage: 'v2',
      level: 'warn',
      event: 'v2_lessons_judge_failed',
      message: `lessons judge for ${symbol} failed: ${describeThrownSafely(error)}`,
      payload: { symbol, debate_id: debated.debateId },
    });
    const failed = skipped(
      DEBATE_SLEEVE_ID,
      symbol,
      venue,
      read,
      hash,
      `llm_error:${describeThrownSafely(error)}`,
    );
    return { ...decision, lessons: verdictOf(failed, picked) };
  }
}

async function decideOne(
  deps: DebateSleeveDeps,
  symbol: string,
  context: SleeveContext,
): Promise<SleeveDecision> {
  const outcome = resolveTechnical(
    deps.bars,
    deps.venueFor,
    symbol,
    context.tradingDate,
    deps.clock.now(),
  );
  if (!outcome.ok) {
    return skipped(DEBATE_SLEEVE_ID, symbol, outcome.venue, outcome.read, '', outcome.reason);
  }
  const { venue, read, history } = outcome;
  const traceId = `v2-${context.tradingDate}-${symbol}`;
  const news = await fetchHeadlines(deps, symbol, context.tradingDate);
  if ('failure' in news) return skipped(DEBATE_SLEEVE_ID, symbol, venue, read, '', news.failure);
  const views = [read.view, newsView(news.headlines, traceId, deps.clock.now())];
  const hash = inputsHash(
    history.slice(-HASHED_HISTORY_DAYS),
    views,
    seatModels(context.tradingDate),
  );
  const cap = deps.panel.spendCap.check(symbol);
  if (!cap.admitted) {
    return skipped(
      DEBATE_SLEEVE_ID,
      symbol,
      venue,
      read,
      hash,
      `${SPEND_CAP_REASON_PREFIX}${cap.kind}`,
    );
  }
  return debateDecision(deps, {
    symbol,
    venue,
    read,
    hash,
    views,
    headlines: news.headlines.length,
    traceId,
    tradingDate: context.tradingDate,
    route: sideRoute(deps.router, symbol, venue, context.tradingDate),
  });
}

export interface TechnicalSleeveDeps {
  readonly bars: BarsSource;
  readonly constituents: (tradingDate: string) => readonly string[];
  readonly venueFor: (symbol: string) => Venue;
  readonly router?: VenueRouter | undefined;
  readonly market: Pick<MarketData, 'gbpUsdAtYearStart'>;
  readonly lseLegRefusal?: string | undefined;
  readonly ukStocks?: ((tradingDate: string) => readonly string[]) | undefined;
}

export function createTechnicalSleeve<Deps extends TechnicalSleeveDeps>(
  id: string,
  spec: SleeveSpec,
  deps: Deps,
  decideOneFor: (deps: Deps, symbol: string, context: SleeveContext) => Promise<SleeveDecision>,
): Sleeve {
  return {
    id,
    spec,
    universe(context): SleeveUniverse {
      return buildUniverse(deps, context.tradingDate);
    },
    async decide(context, instruments): Promise<SleeveOutput> {
      const decisions: SleeveDecision[] = [];
      for (const symbol of instruments) decisions.push(await decideOneFor(deps, symbol, context));
      return { decisions, refusals: [] };
    },
  };
}

export function createDebateSleeve(deps: DebateSleeveDeps): Sleeve {
  return createTechnicalSleeve(DEBATE_SLEEVE_ID, DEBATE_SLEEVE_SPEC, deps, decideOne);
}
