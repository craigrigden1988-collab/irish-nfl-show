/**
 * Irish NFL Show — data fetcher. Run by GitHub Actions; needs Node 20+, no packages.
 *
 * Pulls ESPN + nflverse, trims it to what the app uses, and writes /data/*.json.
 * The app reads these files and only calls ESPN directly for live scores, so no
 * proxy/Worker is involved.
 *
 * A failed source never overwrites a good file: the previous copy stays, and
 * meta.json keeps that file's old "updated" time so the app can show it's stale.
 *
 * Tables are stored as {cols:[...], rows:[[...]]} to keep downloads small.
 */
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'fs';

const SITE = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl';
const CORE = 'https://site.api.espn.com/apis/v2/sports/football/nfl';
const NFLVERSE = 'https://github.com/nflverse/nflverse-data/releases/download';
const GAMES_CSV = 'https://raw.githubusercontent.com/nflverse/nfldata/master/data/games.csv';
const CAREER_START = 1999;

// The season is named after the year it starts; Jan–Aug belongs to the previous one.
function detectSeason() {
  const override = parseInt(process.env.OVERRIDE_SEASON);
  if (override) return override;
  const now = new Date();
  return now.getUTCMonth() + 1 < 9 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
}
const SEASON = detectSeason();
const NOW = new Date().toISOString();

// ── helpers ────────────────────────────────────────────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(url, as = 'json') {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(1500 * attempt);
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; IrishNFLShow/2.0)' }, signal: AbortSignal.timeout(60000) });
      if (r.ok) return await r[as]();
      last = new Error(`HTTP ${r.status} for ${url}`);
      if (r.status === 404) break;
    } catch (e) { last = e; }
  }
  throw last;
}

function parseCSV(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const head = rows.shift() || [];
  return rows.filter(r => r.length === head.length).map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

// nflverse and old franchises -> the abbreviations ESPN uses today
const ABBR = { LA: 'LAR', STL: 'LAR', SD: 'LAC', OAK: 'LV', WAS: 'WSH' };
const team = a => ABBR[a] || a || '';
const num = v => { const n = Number(v); return v === '' || v == null || v === 'NA' || !Number.isFinite(n) ? 0 : Math.round(n * 100) / 100; };
const numOrNull = v => v === '' || v == null || v === 'NA' ? null : num(v);

// drop bulky keys the app never reads (links, logos, betting small print…)
const DROP = new Set(['links', 'link', 'logos', 'logo', 'logoDark', 'tickets', 'geoBroadcasts', 'highlights', 'format', 'guid', 'uid',
  'footer', 'header', 'headlines', 'headshot', 'images', 'statistics', 'isActive', 'color', 'alternateColor', 'curatedRank',
  'provider', 'awayTeamOdds', 'homeTeamOdds', 'moneyline', 'situation', 'jersey', 'seasons', 'featuredAthletes', 'current', 'open_', '$ref', 'featuredBets']);
const prune = o => JSON.parse(JSON.stringify(o, (k, v) => (DROP.has(k) ? undefined : v)));

let oldMeta = {};
try { oldMeta = JSON.parse(readFileSync('data/meta.json', 'utf8')); } catch { /* first run */ }
const updated = { ...(oldMeta.updated || {}) };
const failures = [];
const path = f => `data/${f}.json`;

function save(file, data) {
  mkdirSync('data', { recursive: true });
  const text = JSON.stringify(data);
  writeFileSync(path(file), text);
  updated[file] = NOW;
  console.log(`  ✓  ${file} (${Math.round(text.length / 1024)}KB)`);
}
async function step(label, fn) {
  try { await fn(); }
  catch (e) { failures.push(label); console.error(`  ✗  ${label}: ${e.message}`); }
}
function need(cond, msg) { if (!cond) throw new Error(msg); }

// Guard against nflverse renaming columns: a missing column would otherwise read as 0 for everyone.
function needCols(rows, cols, what) {
  need(rows.length, `${what}: empty file`);
  const missing = cols.filter(c => !(c in rows[0]));
  need(!missing.length, `${what}: missing columns ${missing.join(', ')}`);
}

// ── column sets ────────────────────────────────────────────────────────────
const STATS = ['completions', 'attempts', 'passing_yards', 'passing_tds', 'passing_interceptions', 'sacks_suffered', 'passing_air_yards', 'passing_epa',
  'carries', 'rushing_yards', 'rushing_tds', 'rushing_first_downs', 'rushing_fumbles', 'rushing_epa',
  'receptions', 'targets', 'receiving_yards', 'receiving_tds', 'receiving_air_yards', 'receiving_yards_after_catch', 'receiving_first_downs', 'receiving_epa',
  'special_teams_tds', 'def_tackles_solo', 'def_tackle_assists', 'def_tackles_for_loss', 'def_fumbles_forced', 'def_sacks', 'def_qb_hits',
  'def_interceptions', 'def_pass_defended', 'def_tds', 'fg_made', 'fg_att', 'fg_long', 'pat_made', 'pat_att'];
const WEEK_STATS = ['completions', 'attempts', 'passing_yards', 'passing_tds', 'passing_interceptions', 'sacks_suffered', 'passing_epa',
  'carries', 'rushing_yards', 'rushing_tds', 'receptions', 'targets', 'receiving_yards', 'receiving_tds', 'special_teams_tds',
  'def_tackles_solo', 'def_tackle_assists', 'def_tackles_for_loss', 'def_fumbles_forced', 'def_sacks', 'def_interceptions', 'def_pass_defended', 'def_tds', 'fg_made', 'fg_att'];
const TEAM_STATS = ['completions', 'attempts', 'passing_yards', 'passing_tds', 'passing_interceptions', 'sacks_suffered', 'sack_yards_lost', 'passing_first_downs', 'passing_epa',
  'carries', 'rushing_yards', 'rushing_tds', 'rushing_first_downs', 'rushing_epa', 'fumbles_lost_total', 'def_sacks', 'def_interceptions', 'fumble_recovery_opp',
  'penalties', 'penalty_yards'];
const CAREER = ['passing_yards', 'passing_tds', 'rushing_yards', 'rushing_tds', 'receiving_yards', 'receiving_tds', 'receptions',
  'def_sacks', 'def_interceptions', 'def_tackles_combined', 'def_tackles_for_loss'];

const seasonCSV = y => get(`${NFLVERSE}/stats_player/stats_player_reg_${y}.csv`, 'text').then(parseCSV);

// ── steps ──────────────────────────────────────────────────────────────────
// Weeks 1–18 regular season, 19–22 = wild card, divisional, conference, Super Bowl
// (ESPN's postseason week 4 is the Pro Bowl, so the Super Bowl is week 5).
const POST_WEEK = { 19: 1, 20: 2, 21: 3, 22: 5 };

async function schedule(season) {
  const weeks = {};
  for (let w = 1; w <= 22; w++) {
    const q = w <= 18 ? `seasontype=2&week=${w}` : `seasontype=3&week=${POST_WEEK[w]}`;
    const d = await get(`${SITE}/scoreboard?${q}&dates=${season}`);
    need(!d.season || d.season.year === season, `week ${w} returned season ${d.season?.year}`);
    weeks[w] = prune(d.events || []);
    await sleep(120);
  }
  need(weeks[1].length, 'no week 1 games');
  save(`schedule_${season}`, weeks);
}

async function standings(season) {
  const d = await get(`${CORE}/standings?level=3&season=${season}&seasontype=2`);
  const rows = [];
  for (const conf of d.children || []) for (const div of conf.children || []) for (const e of div.standings?.entries || []) {
    const s = n => e.stats.find(x => x.name === n)?.displayValue ?? '';
    const v = n => e.stats.find(x => x.name === n)?.value ?? 0;
    rows.push({ team: e.team.abbreviation, conf: conf.abbreviation, div: div.name, w: v('wins'), l: v('losses'), t: v('ties'), pct: v('winPercent'),
      pf: v('pointsFor'), pa: v('pointsAgainst'), diff: v('pointDifferential'), streak: s('streak'), seed: v('playoffSeed'), clinch: s('clincher'),
      clinchText: e.stats.find(x => x.name === 'clincher')?.description || '', home: s('Home'), road: s('Road'), vdiv: s('vs. Div.'), vconf: s('vs. Conf.') });
  }
  need(rows.length === 32, `expected 32 teams, got ${rows.length}`);
  save(`standings_${season}`, rows);
}

async function teams() {
  const d = await get(`${SITE}/teams?limit=32`);
  const list = (d.sports?.[0]?.leagues?.[0]?.teams || []).map(({ team: t }) => ({ id: t.id, abbr: t.abbreviation, name: t.displayName, short: t.shortDisplayName, color: t.color }));
  need(list.length === 32, `expected 32 teams, got ${list.length}`);
  save('teams', list);
}

// League-wide endpoint: the per-team one (/teams/KC/injuries) always answers {}.
// ESPN also lists healthy players with a news blurb as "Active"; those are left out.
async function injuries() {
  const d = await get(`${SITE}/injuries`);
  const nameToAbbr = Object.fromEntries(JSON.parse(readFileSync(path('teams'), 'utf8')).map(t => [t.name, t.abbr]));
  need(d.injuries?.length, 'no teams in injuries feed');
  const out = {};
  for (const t of d.injuries) {
    const abbr = nameToAbbr[t.displayName];
    if (!abbr) { console.warn(`     unknown team in injuries: ${t.displayName}`); continue; }
    out[abbr] = t.injuries.filter(i => i.status && i.status !== 'Active').map(i => ({
      name: i.athlete?.displayName, pos: i.athlete?.position?.abbreviation || '', status: i.status, type: i.details?.type || '',
      ret: i.details?.returnDate || '', note: (i.shortComment || '').slice(0, 300), date: i.date }));
  }
  save('injuries', out);
}

async function news() {
  const d = await get(`${SITE}/news?limit=50`);
  const byId = Object.fromEntries(JSON.parse(readFileSync(path('teams'), 'utf8')).map(t => [t.id, t.abbr]));
  const out = (d.articles || []).filter(a => a.links?.web?.href).map(a => ({ h: a.headline, d: a.description || '', url: a.links.web.href, img: a.images?.[0]?.url || '', ts: a.published,
    teams: [...new Set((a.categories || []).filter(c => c.type === 'team').map(c => byId[c.teamId]).filter(Boolean))] }));
  need(out.length, 'no articles');
  save('news', out);
}

// Depth charts have to be fetched here: ESPN doesn't let browsers read that endpoint from another site.
async function squads() {
  const list = JSON.parse(readFileSync(path('teams'), 'utf8')), out = {};
  for (const t of list) {
    const [d, r] = await Promise.all([get(`${SITE}/teams/${t.abbr}/depthcharts`), get(`${SITE}/teams/${t.abbr}/roster`)]);
    out[t.abbr] = {
      depth: (d.depthchart || []).map(f => ({ name: f.name, pos: Object.values(f.positions || {}).map(p => [p.position?.abbreviation || '', (p.athletes || []).slice(0, 4).map(a => [a.id, a.displayName, a.injuries?.[0]?.status || ''])]) })),
      roster: (r.athletes || []).map(g => ({ name: g.position, players: (g.items || []).map(p => [p.id, p.fullName, p.jersey || '', p.position?.abbreviation || '', p.age ?? null, p.experience?.years ?? null, p.college?.name || '']) })),
    };
    await sleep(100);
  }
  need(Object.values(out).filter(t => t.depth.length && t.roster.length).length >= 30, 'too many empty squads');
  save('squads', out);
}

async function games() {
  const all = parseCSV(await get(GAMES_CSV, 'text'));
  needCols(all, ['season', 'game_type', 'week', 'gameday', 'away_team', 'home_team', 'away_score', 'home_score', 'spread_line', 'total_line', 'espn', 'away_rest', 'home_rest', 'referee'], 'games.csv');
  const played = all.filter(g => g.home_score !== '' && g.home_score !== 'NA');
  // spread is from the home side: positive = home team favoured
  save('games', { cols: ['season', 'type', 'week', 'date', 'away', 'as', 'home', 'hs', 'spread', 'total', 'neutral'],
    rows: played.map(g => [num(g.season), g.game_type, num(g.week), g.gameday, team(g.away_team), num(g.away_score), team(g.home_team), num(g.home_score), numOrNull(g.spread_line), numOrNull(g.total_line), g.location === 'Neutral' ? 1 : 0]) });
  save(`game_info_${SEASON}`, Object.fromEntries(all.filter(g => +g.season === SEASON && g.espn).map(g => [g.espn, {
    ar: num(g.away_rest), hr: num(g.home_rest), aqb: g.away_qb_name, hqb: g.home_qb_name, ac: g.away_coach, hc: g.home_coach, ref: g.referee, roof: g.roof, surface: g.surface, div: num(g.div_game) }])));
}

async function players(season) {
  const rows = (await seasonCSV(season)).filter(r => !r.season_type || r.season_type === 'REG');
  needCols(rows, ['player_id', 'games', 'recent_team', ...STATS], `player stats ${season}`);
  save(`players_${season}`, { cols: ['id', 'name', 'pos', 'team', 'games', ...STATS],
    rows: rows.filter(r => STATS.some(s => num(r[s]))).map(r => [r.player_id, r.player_display_name, r.position, team(r.recent_team), num(r.games), ...STATS.map(s => num(r[s]))]) });
}

async function playerWeeks(season) {
  const rows = parseCSV(await get(`${NFLVERSE}/stats_player/stats_player_week_${season}.csv`, 'text'));
  needCols(rows, ['player_id', 'week', 'team', 'opponent_team', ...WEEK_STATS], `weekly player stats ${season}`);
  save(`player_weeks_${season}`, { cols: ['id', 'week', 'team', 'opp', ...WEEK_STATS],
    rows: rows.filter(r => WEEK_STATS.some(s => num(r[s]))).map(r => [r.player_id, num(r.week), team(r.team), team(r.opponent_team), ...WEEK_STATS.map(s => num(r[s]))]) });
}

async function teamWeeks(season) {
  const rows = parseCSV(await get(`${NFLVERSE}/stats_team/stats_team_week_${season}.csv`, 'text'));
  needCols(rows, ['week', 'team', 'opponent_team', ...TEAM_STATS], `weekly team stats ${season}`);
  save(`team_weeks_${season}`, { cols: ['week', 'team', 'opp', ...TEAM_STATS],
    rows: rows.map(r => [num(r.week), team(r.team), team(r.opponent_team), ...TEAM_STATS.map(s => num(r[s]))]) });
}

async function bios() {
  const rows = parseCSV(await get(`${NFLVERSE}/players/players.csv`, 'text'));
  needCols(rows, ['gsis_id', 'display_name', 'espn_id', 'birth_date', 'height', 'weight', 'college_name', 'jersey_number', 'rookie_season', 'last_season', 'draft_year', 'draft_round', 'draft_pick', 'draft_team'], 'players.csv');
  save('bios', { cols: ['id', 'name', 'pos', 'team', 'espn', 'born', 'ht', 'wt', 'college', 'no', 'rookie', 'dy', 'dr', 'dp', 'dt'],
    rows: rows.filter(r => r.gsis_id && +r.last_season >= SEASON - 1).map(r => [r.gsis_id, r.display_name, r.position, team(r.latest_team), r.espn_id, r.birth_date, num(r.height), num(r.weight), r.college_name, r.jersey_number, num(r.rookie_season), num(r.draft_year), num(r.draft_round), num(r.draft_pick), team(r.draft_team)]) });
}

// Career totals for every completed season. Only rebuilt when a season completes; the app adds the current one on top.
async function career() {
  const through = SEASON - 1;
  if (existsSync(path('career'))) {
    try { if (JSON.parse(readFileSync(path('career'), 'utf8')).through === through) return console.log('  –  career already built'); } catch { /* rebuild */ }
  }
  const map = new Map();
  for (let y = CAREER_START; y <= through; y++) {
    const rows = await seasonCSV(y); // any missing season aborts, so totals are never silently short
    needCols(rows, ['player_id', 'def_tackles_solo', 'def_tackle_assists'], `player stats ${y}`);
    for (const r of rows) {
      if (!r.player_id || (r.season_type && r.season_type !== 'REG')) continue;
      r.def_tackles_combined = num(r.def_tackles_solo) + num(r.def_tackle_assists);
      const p = map.get(r.player_id) || { first: y, n: 0, tot: CAREER.map(() => 0), best: CAREER.map(() => [0, 0]) };
      Object.assign(p, { name: r.player_display_name, pos: r.position, team: team(r.recent_team), last: y }); p.n++;
      CAREER.forEach((c, i) => { const v = num(r[c]); p.tot[i] += v; if (v > p.best[i][0]) p.best[i] = [v, y]; });
      map.set(r.player_id, p);
    }
  }
  const rows = [...map].filter(([, p]) => p.tot.some(v => v > 0))
    .map(([id, p]) => [id, p.name, p.pos, p.team, p.first, p.last, p.n, ...p.tot.map(v => Math.round(v * 10) / 10), ...p.best.flat()]);
  save('career', { from: CAREER_START, through, stats: CAREER, cols: ['id', 'name', 'pos', 'team', 'first', 'last', 'seasons', ...CAREER, ...CAREER.flatMap(c => [`${c}_best`, `${c}_year`])], rows });
}

// ── run ────────────────────────────────────────────────────────────────────
async function main() {
  console.log(`🏈  Irish NFL Show data — season ${SEASON} — ${NOW}`);
  let current = oldMeta.season === SEASON ? oldMeta.current_week : 1;
  await step('current week', async () => {
    const d = await get(`${SITE}/scoreboard`);
    if (d.season?.year !== SEASON) return;
    const n = d.week?.number || 1;
    if (d.season.type === 2) current = n;
    else if (d.season.type === 3) current = n >= 5 ? 22 : Math.min(18 + n, 22);
  });
  await step('teams', teams);
  await step('schedule', () => schedule(SEASON));
  await step('standings', () => standings(SEASON));
  await step('injuries', injuries);
  await step('news', news);
  await step('squads', squads);
  await step('games', games);
  await step('players', () => players(SEASON));
  await step('player weeks', () => playerWeeks(SEASON));
  await step('team weeks', () => teamWeeks(SEASON));
  await step('bios', bios);
  // last season is finished: fetch each file once, then leave it alone
  const prev = SEASON - 1;
  for (const [file, fn] of [['schedule', schedule], ['standings', standings], ['players', players], ['player_weeks', playerWeeks], ['team_weeks', teamWeeks]]) {
    if (!existsSync(path(`${file}_${prev}`))) await step(`${file} ${prev}`, () => fn(prev));
  }
  await step('career', career);

  writeFileSync('data/meta.json', JSON.stringify({ generated_at: NOW, season: SEASON, current_week: current, updated, failures }));
  console.log(`Done — week ${current}${failures.length ? ` — FAILED: ${failures.join(', ')}` : ''}`);
  // Total failure should show red in GitHub Actions; partial failures are recorded in meta.json.
  if (failures.length > 6) process.exit(1);
}
main().catch(e => { console.error('Fatal:', e); process.exit(1); });
