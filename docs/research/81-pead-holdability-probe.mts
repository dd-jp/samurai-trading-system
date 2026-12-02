import { readFileSync } from 'node:fs';

const W = new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
const STORE = `${W}/data/bars/parquet`;
const FX = `${W}/data/bars/fx/gbpusd-boe-xudluss.csv`;

const { ParquetBarsSource, currentConstituents } = await import(`${W}/server/apps/v2/data/bars.ts`);
const { liquidityCore } = await import(`${W}/server/apps/v2/signal/universe.ts`);
const { baseRead } = await import(`${W}/server/apps/v2/signal/bar-quality.ts`);
const { positionSizeShares } = await import(`${W}/server/apps/v2/risk/position-size.ts`);
const { minbtl } = await import(`${W}/server/apps/v2/evidence/overfitting.ts`);

const csv = readFileSync(`${W}/data/bars/sp500-constituents.csv`, 'utf8');
const rows = csv
  .split('\n')
  .slice(1)
  .filter((l) => l.trim().length > 0);
const allMembers = new Set<string>();
for (const line of rows) {
  const comma = line.indexOf(',');
  for (const t of line
    .slice(comma + 1)
    .replaceAll('"', '')
    .split(','))
    if (t.trim()) allMembers.add(t.trim());
}

const months: Record<string, string> = {
  Jan: '01',
  Feb: '02',
  Mar: '03',
  Apr: '04',
  May: '05',
  Jun: '06',
  Jul: '07',
  Aug: '08',
  Sep: '09',
  Oct: '10',
  Nov: '11',
  Dec: '12',
};
const fx: Array<[string, number]> = readFileSync(FX, 'utf8')
  .split('\n')
  .slice(1)
  .filter((l) => l.trim())
  .map((l) => {
    const [d, v] = l.split(',');
    const [dd, mon, yyyy] = (d as string).split(' ');
    return [`${yyyy}-${months[mon as string]}-${dd}`, Number(v)];
  });
function gbpUsdAtYearStart(year: number): number {
  let rate = Number.NaN;
  for (const [date, value] of fx) if (date <= `${year}-01-01`) rate = value;
  return rate;
}

const bars = new ParquetBarsSource(STORE, 'alpaca');
await bars.prime();

const withBars = [...allMembers].filter(
  (s) =>
    bars.load(s) !== undefined ||
    bars.load(s.replace('.', '-')) !== undefined ||
    bars.load(s.replace('.', '/')) !== undefined,
);
console.log(
  JSON.stringify({
    membersSince20160104: allMembers.size,
    membersWithAlpacaSeries: withBars.length,
    csvFirst: rows[0]?.slice(0, 10),
    csvLast: rows.at(-1)?.slice(0, 10),
  }),
);

const spy = bars.load('SPY').bars.map((b: { date: string }) => b.date) as string[];
const POOL = 63;
const from = spy[POOL] as string;
const to = '2025-09-24';
const sessions = spy.filter((d) => d >= from && d <= to).length;
const years =
  (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / (365.25 * 86_400_000);
const limit = minbtl(
  { start: new Date(`${from}T00:00:00Z`), end: new Date(`${to}T00:00:00Z`) },
  0.6,
).limit;
const c2 = minbtl(
  { start: new Date('2016-10-11T00:00:00Z'), end: new Date('2025-09-24T00:00:00Z') },
  0.6,
).limit;
const c3 = minbtl(
  { start: new Date('2006-01-03T00:00:00Z'), end: new Date('2025-09-24T00:00:00Z') },
  0.6,
).limit;
const alt = minbtl(
  { start: new Date('2016-01-04T00:00:00Z'), end: new Date('2025-09-24T00:00:00Z') },
  0.6,
).limit;
const fold = sessions / 16;
console.log(
  JSON.stringify({
    spyFirst: spy[0],
    from,
    to,
    sessions,
    years,
    minbtlLimit: limit,
    candidate2Check: c2,
    candidate3Check: c3,
    alpacaStartLimit: alt,
    foldSessions: fold,
    interiorFoldLeft: Object.fromEntries(
      [10, 20, 40, 60].map((e) => [e, Math.floor(fold) - 2 * e]),
    ),
  }),
);

const market = { gbpUsdAtYearStart };
const quarterStarts = spy.filter(
  (d, i) =>
    i > 0 &&
    d >= from &&
    d <= to &&
    d.slice(0, 7) !== (spy[i - 1] as string).slice(0, 7) &&
    ['01', '04', '07', '10'].includes(d.slice(5, 7)),
);
quarterStarts.push('2025-09-24');
const cells: Array<[number, number]> = [
  [0.0025, 5],
  [0.005, 5],
  [0.01, 5],
  [0.005, 3],
];
const EQUITY = 7_000;
const perDate: Array<Record<string, number | string>> = [];
const everTop = new Set<string>();
for (const date of quarterStarts) {
  const pool = { bars, tradingDate: date, venueFor: () => 'alpaca', market };
  const top = liquidityCore(currentConstituents(csv, date), pool, 300) as string[];
  for (const s of top) everTop.add(s);
  const rate = gbpUsdAtYearStart(Number(date.slice(0, 4)));
  const row: Record<string, number | string> = { date, top: top.length };
  const notionalPct: number[] = [];
  let overNotional = 0;
  for (const [risk, stop] of cells) {
    let holdable = 0;
    for (const s of top) {
      const history = bars
        .load(s)
        .bars.filter((b: { date: string }) => b.date < date)
        .slice(-40);
      const read = baseRead(history, 1, 20);
      if (read?.atr === undefined) continue;
      const shares = positionSizeShares({
        equityGbp: EQUITY,
        riskFraction: risk,
        priceGbp: read.price / rate,
        atrGbp: read.atr / rate,
        stopAtrMultiple: stop,
        sizeMultiplier: 1,
        macroDay: false,
        volumeCapShares: Number.POSITIVE_INFINITY,
      });
      if (shares >= 1) holdable++;
      if (risk === 0.005 && stop === 5) {
        if (read.price / rate > EQUITY * 0.1) overNotional++;
        if (shares >= 1) notionalPct.push((shares * read.price) / rate / EQUITY);
      }
    }
    row[`r${risk * 100}_s${stop}`] = holdable;
  }
  notionalPct.sort((a, b) => a - b);
  row.medianNotionalPct = Number(
    ((notionalPct[Math.floor(notionalPct.length / 2)] ?? 0) * 100).toFixed(2),
  );
  row.priceOverNotionalCap = overNotional;
  perDate.push(row);
}
for (const r of perDate) console.log(JSON.stringify(r));
const keys = Object.keys(perDate[0] as object).filter((k) => k !== 'date');
const summary: Record<string, unknown> = { dates: perDate.length, everInTop300: everTop.size };
for (const k of keys) {
  const v = perDate.map((r) => Number(r[k])).sort((a, b) => a - b);
  summary[k] = { min: v[0], median: v[Math.floor(v.length / 2)], max: v.at(-1) };
}
console.log(JSON.stringify(summary));
