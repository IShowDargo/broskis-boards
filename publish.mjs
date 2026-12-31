/**
 * Copies the public leaderboards to files, so that a visitor reads only the runs posted since.
 *
 *   node publish.mjs [folder] [--whole]
 *
 * The runs posted since the last time are asked for once, for all boards together: one read for each
 * run, and one when there is none. Today's board is read whole every two hours, as names and outfits
 * may still change. --whole reads every board whole, which drops runs that were removed from the
 * database. Only boards that changed are written. `seen.json` says how far the last time got.
 *
 * The same file runs in https://github.com/IShowDargo/broskis-boards every half hour, and here
 * before a build, where public/boards is what the game falls back on. What the owner took off the
 * leaderboards is left out. Whether a run gives its time is checked by every browser.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const SITE = 'https://cross-country-broskis.web.app';
const FIRST_DAY = '2026-12-18';
/** Later than this, a day's board is left as it is: hardly anyone runs it any more. */
const DAYS = 7;
/** The rules refuse longer queries. */
const PAGE = 100;
/** A career board has the fastest hundred, a daily one everyone. As in src/net.ts. */
const sizeOf = (parent) => (parent.startsWith('courses/') ? 5000 : 100);
/** A run may be saved a moment after the time it carries, so the last seconds are asked for again. */
const MARGIN = 5;
const WHOLE_MS = 2 * 3600_000;
/** Where the career courses are listed, one to a line. Only in the game's own repository. */
const LIST = 'tests/unit/courses.snap.txt';

const whole = process.argv.includes('--whole');
const folder = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 'public/boards';

const config = await (await fetch(`${SITE}/__/firebase/init.json`)).json();
const root = `https://firestore.googleapis.com/v1/projects/${config.projectId}/databases/(default)/documents`;

const plain = (v) =>
  'mapValue' in v
    ? Object.fromEntries(Object.entries(v.mapValue.fields ?? {}).map(([k, f]) => [k, plain(f)]))
    : 'integerValue' in v || 'doubleValue' in v
      ? Number(v.integerValue ?? v.doubleValue)
      : 'timestampValue' in v
        ? Date.parse(v.timestampValue)
        : 'arrayValue' in v
          ? (v.arrayValue.values ?? []).map(plain)
          : v.stringValue;

let reads = 0;
async function ask(parent, query, tries = 20) {
  const response = await fetch(`${root}${parent && `/${parent}`}:runQuery?key=${config.apiKey}`, {
    method: 'POST',
    body: JSON.stringify({
      structuredQuery: { from: [{ collectionId: 'runs' }], limit: PAGE, ...query },
    }),
  });
  if (response.status === 429 && tries > 1) {
    await new Promise((done) => setTimeout(done, 3000));
    return ask(parent, query, tries - 1);
  }
  if (!response.ok) throw new Error(`${parent}: ${response.status}`);
  const rows = await response.json();
  const found = rows.filter((r) => r.document);
  reads += Math.max(1, found.length);
  const runs = found.map(({ document: { name, fields } }) => ({
    ...plain({ mapValue: { fields } }),
    uid: name.split('/').at(-1),
    ...(parent ? {} : { board: name.split('/documents/')[1].replace(/\/runs\/[^/]+$/, '') }),
  }));
  const end = found.at(-1)?.document.name;
  return { runs, end, last: [Math.floor(Date.parse(rows.at(-1).readTime) / 1000) - MARGIN, 0] };
}

/** Players and runs that the owner took off the leaderboards. */
async function readHidden() {
  const response = await fetch(`${root}/moderation/hidden?key=${config.apiKey}`);
  if (response.status === 404) return {};
  if (!response.ok) throw new Error(`moderation/hidden: ${response.status}`);
  return plain({ mapValue: await response.json() });
}
const { people = [], runs: single = [], names = [] } = await readHidden();
/** A name the owner refused shows as in src/core/names.ts, also on boards copied before. */
const clean = (runs) =>
  runs.map((r) => (names.includes(r.name.toLowerCase()) ? { ...r, name: 'Runner' } : r));
const isShown = (parent) => {
  const gone = new Set(single);
  return ({ uid, timeMs }) => !people.includes(uid) && !gone.has(`${parent}/runs/${uid}@${timeMs}`);
};

/** Reads on until the board is full or everyone is on it. */
async function fastest(parent) {
  const size = sizeOf(parent);
  const orderBy = [{ field: { fieldPath: 'timeMs' } }, { field: { fieldPath: '__name__' } }];
  const first = await ask(parent, { orderBy });
  const runs = first.runs.filter(isShown(parent));
  let page = first;
  while (runs.length < size && page.runs.length === PAGE) {
    const values = [
      { integerValue: String(page.runs.at(-1).timeMs) },
      { referenceValue: page.end },
    ];
    page = await ask(parent, { orderBy, startAt: { values, before: false } });
    runs.push(...page.runs.filter(isShown(parent)));
  }
  return { runs: runs.slice(0, size), last: first.last };
}
const since = (parent, [seconds]) =>
  ask(parent, {
    orderBy: [{ field: { fieldPath: 'at' } }],
    startAt: {
      values: [{ timestampValue: new Date(seconds * 1000).toISOString() }],
      before: false,
    },
  });

/** All runs posted since then, by their boards. Null when the database cannot tell. */
async function newer([seconds]) {
  const from = [{ collectionId: 'runs', allDescendants: true }];
  const orderBy = [{ field: { fieldPath: 'at' } }, { field: { fieldPath: '__name__' } }];
  const boards = new Map();
  let values = [{ timestampValue: new Date(seconds * 1000).toISOString() }];
  let before = true;
  let last;
  try {
    for (;;) {
      const page = await ask('', { from, orderBy, startAt: { values, before } });
      last ??= page.last;
      for (const { board, ...run } of page.runs)
        boards.set(board, (boards.get(board) ?? new Map()).set(run.uid, run));
      if (page.runs.length < PAGE) return { boards, last };
      values = [
        { timestampValue: new Date(page.runs.at(-1).at).toISOString() },
        { referenceValue: page.end },
      ];
      before = false;
    }
  } catch (error) {
    console.error(`Asking board by board: ${error.message}`);
    return null;
  }
}

/** Copies one board. True if it changed. */
async function copy(parent, always, news) {
  const file = join(folder, `${parent}.json`);
  const old = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  const size = sizeOf(parent);
  let now = null;
  if (old && !always && old.size === size) {
    const { runs, last } = news
      ? { runs: [...(news.boards.get(parent)?.values() ?? [])], last: news.last }
      : await since(parent, old.last);
    if (news || runs.length < PAGE) {
      const again = new Set(runs.map((r) => r.uid));
      const all = [...old.runs.filter((r) => !again.has(r.uid)), ...runs];
      const shown = all.filter(isShown(parent));
      // A full board with a gap has to be read again, to know who is next.
      if (shown.length >= size || old.runs.length < size)
        now = { runs: shown.sort((a, b) => a.timeMs - b.timeMs).slice(0, size), last };
    }
  }
  now ??= await fastest(parent);
  now.runs = clean(now.runs);
  const print = (runs) => JSON.stringify([...runs].sort((a, b) => (a.uid < b.uid ? -1 : 1)));
  if (old?.size === size && print(old.runs) === print(now.runs)) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({ id: `${parent}/runs`, at: 0, size, last: now.last, runs: now.runs }),
  );
  return true;
}

/** The game's own list, or else the one it published with its last build. */
async function courses() {
  const kept = join(folder, 'courses.json');
  if (!existsSync(LIST)) {
    const response = await fetch(`${SITE}/boards/courses.json`);
    if (response.ok) writeFileSync(kept, await response.text());
    return JSON.parse(readFileSync(kept, 'utf8'));
  }
  const list = readFileSync(LIST, 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split(' ')[0]);
  mkdirSync(folder, { recursive: true });
  writeFileSync(kept, JSON.stringify(list));
  return list;
}

const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Los_Angeles' }).format();
const STATE = join(folder, 'seen.json');
const seen = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : null;
// The first time there is nothing to go on from, so each board is asked, and only the hour is noted.
const found = await newer(seen?.last ?? [Math.floor(Date.now() / 1000) - MARGIN, 0]);
const news = seen && !whole ? found : null;
const fresh = seen?.day === today && Date.now() - seen.whole < WHOLE_MS;

const boards = (await courses()).map((c) => ({ parent: `records/${c}`, always: whole }));
for (let t = Date.parse(FIRST_DAY); ; t += 864e5) {
  const day = new Date(t).toISOString().slice(0, 10);
  if (day > today) break;
  const parent = `courses/${day}-v1`;
  const late = Date.parse(today) - t > DAYS * 864e5 && !news?.boards.has(parent);
  if (!late || !existsSync(join(folder, `${parent}.json`)))
    boards.push({ parent, always: whole || (day === today && !(news && fresh)) });
}

let changed = 0;
for (const { parent, always } of boards) if (await copy(parent, always, news)) changed++;

// For the owner's dashboard, so that it does not have to count them.
const sizes = {};
for (const { parent } of boards)
  if (parent.startsWith('records/')) {
    const { runs } = JSON.parse(readFileSync(join(folder, `${parent}.json`), 'utf8'));
    sizes[parent] = runs.length;
  }
writeFileSync(join(folder, 'sizes.json'), JSON.stringify(sizes));
if (found)
  writeFileSync(
    STATE,
    JSON.stringify({
      last: found.last,
      day: today,
      whole: news && fresh ? seen.whole : Date.now(),
    }),
  );
console.log(`${boards.length} boards looked at, ${changed} changed, ${reads} reads.`);
