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
import { gunzipSync } from 'zlib';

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

async function get(url, as = 'json', headers = {}) {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(1500 * attempt);
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; IrishNFLShow/2.0)', ...headers }, signal: AbortSignal.timeout(60000) });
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
    try { const old = JSON.parse(readFileSync(path('career'), 'utf8')); if (old.through === through && old.cols.includes('start')) return console.log('  –  career already built'); } catch { /* rebuild */ }
  }
  // rookie season tells the app whose totals are missing years before CAREER_START
  const info = parseCSV(await get(`${NFLVERSE}/players/players.csv`, 'text')); needCols(info, ['gsis_id', 'rookie_season'], 'players.csv');
  const rookie = new Map(info.map(r => [r.gsis_id, num(r.rookie_season)]));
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
    .map(([id, p]) => [id, p.name, p.pos, p.team, rookie.get(id) || p.first, p.first, p.last, p.n, ...p.tot.map(v => Math.round(v * 10) / 10), ...p.best.flat()]);
  save('career', { from: CAREER_START, through, stats: CAREER, cols: ['id', 'name', 'pos', 'team', 'start', 'first', 'last', 'seasons', ...CAREER, ...CAREER.flatMap(c => [`${c}_best`, `${c}_year`])], rows });
}

// ── game reviews (from play-by-play) ───────────────────────────────────────
// Reads only the columns we need: the full file has 370+ columns and 40,000+ rows.
function pickCSV(text, want) {
  const out = []; let head = null, idx = null, row = [], cell = '', quoted = false;
  const end = () => {
    row.push(cell); cell = '';
    if (!head) { head = row; const missing = want.filter(c => !head.includes(c)); need(!missing.length, `play-by-play: missing columns ${missing.join(', ')}`); idx = want.map(c => head.indexOf(c)); }
    else if (row.length === head.length) out.push(Object.fromEntries(want.map((c, i) => [c, row[idx[i]]])));
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c; }
    else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') end();
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) end();
  return out;
}
const PBP = ['game_id', 'week', 'home_team', 'away_team', 'posteam', 'qtr', 'time', 'game_seconds_remaining', 'play_type', 'down', 'yards_gained', 'epa', 'success', 'two_point_attempt', 'qb_kneel', 'qb_spike',
  'third_down_converted', 'third_down_failed', 'fourth_down_converted', 'fourth_down_failed', 'interception', 'fumble_lost', 'fumbled_1_team', 'fumbled_2_team', 'fumble_recovery_1_team', 'fumble_recovery_2_team', 'fixed_drive', 'fixed_drive_result', 'drive_play_count', 'drive_first_downs', 'drive_inside20',
  'total_home_score', 'total_away_score', 'home_wp', 'home_wp_post', 'wpa', 'penalty', 'desc'];

function reviewGame(plays, home, away) {
  const n = v => v === '' || v === 'NA' ? 0 : +v, r = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
  const other = t => t === home ? away : home, score = (p, t) => n(t === home ? p.total_home_score : p.total_away_score);
  const last = plays[plays.length - 1];
  // points in each quarter; 5 = overtime
  const q = { [away]: [], [home]: [] }; let was = { [away]: 0, [home]: 0 };
  for (let k = 1; k <= 5; k++) {
    const inQ = plays.filter(p => Math.min(+p.qtr, 5) === k); if (!inQ.length) continue;
    const e = inQ[inQ.length - 1];
    for (const t of [away, home]) { q[t].push(score(e, t) - was[t]); was[t] = score(e, t); }
  }
  const drives = []; // consecutive plays that share a drive number
  for (const p of plays) { if (p.fixed_drive === '' || p.fixed_drive === 'NA') continue; let d = drives[drives.length - 1]; if (!d || d.no !== p.fixed_drive) drives.push(d = { no: p.fixed_drive, plays: [] }); d.plays.push(p); }
  // the side with the ball: kick-offs name the receiving team, so ask the scrimmage plays first
  for (const d of drives) { const s = d.plays.find(p => ['run', 'pass', 'field_goal', 'punt', 'qb_kneel', 'qb_spike'].includes(p.play_type)) || d.plays.find(p => p.posteam); d.team = s?.posteam || ''; d.first = s || d.plays[0]; d.res = d.plays[0].fixed_drive_result; }
  const real = plays.filter(p => (p.play_type === 'run' || p.play_type === 'pass') && p.two_point_attempt !== '1' && p.epa !== '' && p.epa !== 'NA');
  const turnovers = [];
  plays.forEach((p, i) => {
    if (p.play_type === 'no_play') return;
    // one play can hold two turnovers: an interception that is then fumbled back
    // a fumble only counts if the other side recovered it
    const lost = k => p.fumble_lost === '1' && p[`fumbled_${k}_team`] && p[`fumble_recovery_${k}_team`] && p[`fumbled_${k}_team`] !== p[`fumble_recovery_${k}_team`] ? p[`fumbled_${k}_team`] : '';
    const fum = [lost(1), lost(2)].filter(Boolean); if (p.fumble_lost === '1' && !fum.length && p.fumbled_1_team) fum.push(p.fumbled_1_team);
    for (const by of [p.interception === '1' && p.posteam, ...fum].filter(Boolean)) {
    // points the other side scored on the play itself or on the drive that followed it
    const to = other(by), di = drives.findIndex(d => d.plays.includes(p)), nx = di >= 0 && drives[di + 1]?.team === to ? drives[di + 1] : null;
    const sameHalf = nx && (+nx.first.qtr <= 2) === (+p.qtr <= 2), before = i ? score(plays[i - 1], to) : 0, on = score(p, to) - before;
    const endPlay = on ? drives[di].plays[drives[di].plays.length - 1] : sameHalf ? nx.plays[nx.plays.length - 1] : p;
    turnovers.push({ by, pts: Math.max(0, score(endPlay, to) - before) });
    }
  });
  const side = t => {
    const mine = real.filter(p => p.posteam === t), dr = drives.filter(d => d.team === t && d.plays.some(p => ['run', 'pass', 'punt', 'field_goal'].includes(p.play_type)));
    const unit = l => [l.length, l.length ? r(l.reduce((s, p) => s + +p.epa, 0) / l.length) : null, l.length ? Math.round(100 * l.filter(p => p.success === '1').length / l.length) : null];
    const rz = dr.filter(d => d.plays.some(p => p.drive_inside20 === '1')), c = f => mine.filter(f).length;
    return {
      all: unit(mine), h1: unit(mine.filter(p => +p.qtr <= 2)), h2: unit(mine.filter(p => +p.qtr > 2)), pass: unit(mine.filter(p => p.play_type === 'pass')), run: unit(mine.filter(p => p.play_type === 'run')),
      yds: mine.reduce((s, p) => s + n(p.yards_gained), 0), xp: c(p => p.play_type === 'pass' && n(p.yards_gained) >= 20), xr: c(p => p.play_type === 'run' && n(p.yards_gained) >= 10),
      d3: [c(p => p.third_down_converted === '1'), c(p => p.third_down_converted === '1' || p.third_down_failed === '1')], d4: [c(p => p.fourth_down_converted === '1'), c(p => p.fourth_down_converted === '1' || p.fourth_down_failed === '1')],
      drives: dr.length, tao: dr.filter(d => d.res === 'Punt' && n(d.first.drive_first_downs) === 0 && n(d.first.drive_play_count) <= 3).length, rz: [rz.filter(d => d.res === 'Touchdown').length, rz.length],
      to: turnovers.filter(x => x.by === t).length, pot: turnovers.filter(x => x.by !== t).reduce((s, x) => s + x.pts, 0),
    };
  };
  const tidy = d => d.replace(/^\([\d:]+\)\s*/, '').replace(/\s*\([^()]*\)\.?$/, '.').replace(/^\((Shotgun|No Huddle|No Huddle, Shotgun)\)\s*/, '').replace(/\d+-(?=[A-Z])/g, '').replace(/\s*\[[^\]]*\]/g, '')
    .replace(/\s*\*\* Injury Update:.*$/, '').replace(/, Center-[^,]+, Holder-[^,.]+(\.[^,.]+)?\.?/, '.').replace(/ Penalty on [^.]*?, declined\./, '').replace(/ [A-Z]{2,3}-[A-Z]\.[^.]*? was injured during the play\./, '').replace(/\bWAS\b/g, 'WSH').replace(/\bLA (?=\d)/g, 'LAR ').slice(0, 220);
  const swing = plays.filter(p => p.wpa !== '' && p.wpa !== 'NA' && !['', 'no_play', 'NA'].includes(p.play_type)).sort((a, b) => Math.abs(b.wpa) - Math.abs(a.wpa)).slice(0, 6);
  const big = swing.map(p => { const gain = p.posteam === home ? +p.wpa : -p.wpa; return { q: +p.qtr, t: p.time, team: team(gain > 0 ? home : away), w: Math.round(Math.abs(p.wpa) * 100), d: tidy(p.desc), s: [n(p.total_away_score), n(p.total_home_score)] }; });
  const scores = []; let pa = 0, ph = 0;
  for (const p of plays) { const a = n(p.total_away_score), h = n(p.total_home_score); if (a === pa && h === ph) continue; const who = a > pa ? away : home, pts = a > pa ? a - pa : h - ph; const l = scores[scores.length - 1];
    if (pts <= 2 && l && l.team === team(who) && l.pts === 6) { l.pts += pts; l.s = [a, h]; } else scores.push({ q: +p.qtr, t: p.time, team: team(who), pts, d: tidy(p.desc), s: [a, h] }); pa = a; ph = h; }
  // win probability for the home side, about one point a minute: [seconds played, %]
  const wp = []; let mark = -99; const len = plays.some(p => +p.qtr > 4) ? 4200 : 3600;
  for (const p of plays) { if (p.home_wp === '' || p.home_wp === 'NA') continue; const s = +p.qtr > 4 ? 3600 + Math.max(0, 600 - n(p.game_seconds_remaining)) : 3600 - n(p.game_seconds_remaining); if (s - mark >= 50) { wp.push([s, Math.round(p.home_wp * 100)]); mark = s; } }
  const hs = score(last, home), as = score(last, away); wp.push([Math.max(len === 3600 ? 3600 : mark + 1, mark + 1), hs > as ? 100 : hs < as ? 0 : 50]);
  return { as, hs, q: [q[away], q[home]], a: side(away), h: side(home), big, scores, wp };
}
async function reviews(season) {
  const ids = Object.fromEntries(parseCSV(await get(GAMES_CSV, 'text')).filter(g => +g.season === season && g.espn && g.home_score !== '' && g.home_score !== 'NA').map(g => [g.game_id, g]));
  const plays = pickCSV(gunzipSync(Buffer.from(await get(`${NFLVERSE}/pbp/play_by_play_${season}.csv.gz`, 'arrayBuffer'))).toString('utf8'), PBP), by = {};
  for (const p of plays) (by[p.game_id] ||= []).push(p);
  // the official team stats settle the rare fumble that play-by-play leaves unclear
  const tw = JSON.parse(readFileSync(path(`team_weeks_${season}`), 'utf8')), ix = Object.fromEntries(tw.cols.map((c, i) => [c, i])), official = {};
  tw.rows.forEach(r => { official[`${r[ix.week]}|${r[ix.team]}`] = r[ix.passing_interceptions] + r[ix.fumbles_lost_total]; });
  const out = {}; let bad = 0, fixed = 0;
  for (const [id, list] of Object.entries(by)) {
    const g = ids[id]; if (!g) continue;
    const x = reviewGame(list, list[0].home_team, list[0].away_team);
    if (x.hs !== +g.home_score || x.as !== +g.away_score) { bad++; console.warn(`     review skipped, score doesn't match: ${id} ${x.as}-${x.hs} v ${g.away_score}-${g.home_score}`); continue; }
    for (const [k, t] of [['a', g.away_team], ['h', g.home_team]]) { const n = official[`${g.week}|${team(t)}`]; if (n != null && n !== x[k].to) { x[k].to = n; fixed++; } }
    delete x.hs; delete x.as; out[g.espn] = x;
  }
  need(Object.keys(out).length && bad <= 3, `${bad} games didn't match their final score`);
  if (fixed) console.log(`     ${fixed} turnover counts taken from the official stats`);
  save(`reviews_${season}`, out);
}

// ── draft ──────────────────────────────────────────────────────────────────
// ESPN doesn't let browsers read its draft feed, so results are saved here. On draft nights the workflow runs every 15 minutes.
async function draft(year) {
  const d = await get(`${SITE}/draft?season=${year}`); need(d.year === year, `draft returned ${d.year}`);
  const abbr = Object.fromEntries((d.teams || []).map(t => [t.id, t.abbreviation])), pos = Object.fromEntries((d.positions || []).map(p => [p.id, p.abbreviation]));
  const at = (p, k) => { const v = p.athlete?.attributes?.find(a => a.name === k)?.displayValue; return v == null || v === '' || !Number.isFinite(+v) ? null : +v; };
  save(`draft_${year}`, { year, state: d.status?.state || 'pre', round: d.status?.round || 1,
    needs: Object.fromEntries((d.teams || []).filter(t => t.needs?.length).map(t => [t.abbreviation, t.needs.map(x => [pos[x.positionId] || '', x.met ? 1 : 0])])),
    picks: (d.picks || []).map(p => ({ id: String(p.athlete?.id || ''), n: p.overall, r: p.round, team: abbr[p.teamId] || '', name: p.athlete?.displayName || '', pos: pos[p.athlete?.position?.id] || '', college: p.athlete?.team?.location || '', rank: at(p, 'overall'), prank: at(p, 'rank'), grade: at(p, 'grade'), trade: p.traded ? 1 : 0, note: p.tradeNote || '' })) });
}
// ESPN's ranked prospects for the next draft, with college stats. Being listed doesn't mean a player has declared.
// About three requests per player, so it only runs once a day.
const DRAFT_CORE = 'https://sports.core.api.espn.com/v2/sports/football/leagues';
const CFB = 'https://site.web.api.espn.com/apis/common/v3/sports/football/college-football/athletes';
const CFB_STATS = {
  passing: ['completions', 'passingAttempts', 'completionPct', 'passingYards', 'passingTouchdowns', 'interceptions', 'QBRating'],
  rushing: ['rushingAttempts', 'rushingYards', 'yardsPerRushAttempt', 'rushingTouchdowns'],
  receiving: ['receptions', 'receivingYards', 'yardsPerReception', 'receivingTouchdowns'],
  defensive: ['totalTackles', 'soloTackles', 'sacks', 'passesDefended', 'interceptions', 'fumblesForced'],
};
async function pool(list, fn, size = 8) {
  const out = []; let i = 0;
  await Promise.all([...Array(size)].map(async () => { while (i < list.length) { const n = i++; out[n] = await fn(list[n]); } }));
  return out;
}
async function prospects(year) {
  const file = `prospects_${year}`, old = existsSync(path(file)) && JSON.parse(readFileSync(path(file), 'utf8'));
  if (old && Date.now() - new Date(old.at) < 20 * 36e5) return console.log('  –  prospects already fetched today');
  const https = u => u.replace('http://', 'https://'), idOf = ref => ref?.split('?')[0].split('/').pop() || '', key = n => n.toLowerCase().replace(/[^a-z]/g, '');
  const list = await get(`${DRAFT_CORE}/nfl/seasons/${year}/draft/athletes?limit=1000`);
  if (!list.items?.length) return console.log(`  –  no ${year} prospects yet`);
  const attr = (a, k) => num(a.attributes?.find(x => x.name === k)?.displayValue);
  const all = (await pool(list.items, x => get(https(x.$ref)))).filter(a => a.displayName && attr(a, 'overall')).sort((a, b) => attr(a, 'overall') - attr(b, 'overall')).slice(0, 300);
  need(all.length >= 50, `only ${all.length} ranked prospects`);
  const schools = Object.fromEntries((await get(`${SITE.replace('/nfl', '/college-football')}/teams?limit=1000`)).sports[0].leagues[0].teams.map(({ team: t }) => [t.id, t]));
  const rosters = {}; let missed = 0;
  const rows = await pool(all, async a => {
    const sid = idOf(a.college?.$ref); let cid = idOf(a.athlete?.$ref);
    if (!cid && sid) { // ESPN hasn't linked a few players to their college page: find them on the roster
      const r = await (rosters[sid] ||= get(`${SITE.replace('/nfl', '/college-football')}/teams/${sid}/roster`).catch(() => ({})));
      const hit = (r.athletes || []).flatMap(g => g.items || []).filter(p => key(p.displayName) === key(a.displayName)); if (hit.length === 1) cid = hit[0].id;
    }
    const [b, st] = cid ? await Promise.all([get(`${DRAFT_CORE}/college-football/athletes/${cid}`).catch(() => null), get(`${CFB}/${cid}/stats`).catch(() => null)]) : [];
    if (!b) missed++;
    const stats = {};
    for (const c of st?.categories || []) {
      const want = CFB_STATS[c.name]; if (!want) continue; const at = want.map(n => c.names.indexOf(n)); need(at.every(i => i >= 0), `college ${c.name} stats changed: ${c.names}`);
      const seasons = c.statistics.map(t => [t.season.year, Object.values(st.teams || {}).find(x => x.slug === t.teamSlug)?.location || '', ...at.map(i => num(String(t.stats[i]).replace(/,/g, '')))]).filter(r => r.slice(2).some(v => v)); if (seasons.length) stats[c.name] = seasons;
    }
    const home = b?.birthPlace ? [b.birthPlace.city, b.birthPlace.state || b.birthPlace.country].filter(Boolean).join(', ') : '';
    return { id: a.id, cid, name: a.displayName, pos: a.position?.abbreviation || '', rank: attr(a, 'overall'), prank: attr(a, 'rank'), sid, school: schools[sid]?.location || '', color: schools[sid]?.color || '', ht: num(a.height), wt: num(a.weight), cls: b?.experience?.displayValue || '', no: b?.jersey || '', home, stats };
  });
  need(missed <= rows.length * 0.15, `${missed} of ${rows.length} prospects had no college page`);
  save(file, { year, at: NOW, statCols: CFB_STATS, rows });
}
async function draftHistory() {
  const rows = parseCSV(await get(`${NFLVERSE}/draft_picks/draft_picks.csv`, 'text'));
  needCols(rows, ['season', 'round', 'pick', 'team', 'gsis_id', 'pfr_player_name', 'position', 'college', 'games', 'probowls'], 'draft_picks.csv');
  const PFR = { GNB: 'GB', KAN: 'KC', NWE: 'NE', NOR: 'NO', SFO: 'SF', TAM: 'TB', LVR: 'LV', RAM: 'LAR', LAR: 'LAR', SDG: 'LAC', RAI: 'LV', PHO: 'ARI', HTX: 'HOU', CLT: 'IND', RAV: 'BAL', OTI: 'TEN', CRD: 'ARI' };
  save('draft_history', { cols: ['year', 'r', 'n', 'team', 'id', 'name', 'pos', 'college', 'games', 'pb'],
    rows: rows.filter(r => +r.season >= 2010).map(r => [num(r.season), num(r.round), num(r.pick), PFR[r.team] || team(r.team), r.gsis_id, r.pfr_player_name, r.position, r.college, num(r.games), num(r.probowls)]) });
}
// Recorded trades of next year's picks. Kept as trades, not turned into "who owns what": conditions and swaps make that unreliable.
async function pickTrades(year) {
  const rows = parseCSV(await get(`${NFLVERSE}/trades/trades.csv`, 'text')); needCols(rows, ['trade_date', 'gave', 'received', 'pick_season', 'pick_round'], 'trades.csv');
  save('pick_trades', { year, through: rows.map(r => r.trade_date).sort().pop(), rows: rows.filter(r => +r.pick_season === year).map(r => ({ date: r.trade_date, from: team(r.gave), to: team(r.received), r: num(r.pick_round), cond: r.conditional === '1' ? 1 : 0 })) });
}
async function combine(year) {
  const rows = parseCSV(await get(`${NFLVERSE}/combine/combine.csv`, 'text')); needCols(rows, ['season', 'player_name', 'pos', 'school', 'ht', 'wt', 'forty', 'bench', 'vertical', 'broad_jump', 'cone', 'shuttle'], 'combine.csv');
  const mine = rows.filter(r => +r.season === year); if (!mine.length) return console.log(`  –  no ${year} combine results yet`);
  save(`combine_${year}`, { cols: ['name', 'pos', 'school', 'ht', 'wt', 'forty', 'bench', 'vert', 'broad', 'cone', 'shuttle'], rows: mine.map(r => [r.player_name, r.pos, r.school, r.ht, ...['wt', 'forty', 'bench', 'vertical', 'broad_jump', 'cone', 'shuttle'].map(k => numOrNull(r[k]))]) });
}

// Recruiting, transfers and advanced stats for the prospects, from CollegeFootballData.com. Free plan: 1,000 requests a month.
// This makes 14 requests every three days. The key is the CFBD_API_KEY secret in GitHub; it must never reach data/ or index.html.
async function college(year) {
  const file = `college_${year}`, KEY = process.env.CFBD_API_KEY, S = year - 1;
  if (!existsSync(path(`prospects_${year}`))) return;
  if (!KEY) return console.log('  –  college data skipped: no CFBD_API_KEY');
  const old = existsSync(path(file)) && JSON.parse(readFileSync(path(file), 'utf8'));
  if (old && Date.now() - new Date(old.at) < 70 * 36e5) return console.log('  –  college data fetched recently');
  const api = q => get(`https://api.collegefootballdata.com/${q}`, 'json', { Authorization: `Bearer ${KEY}` });
  const key = n => String(n || '').normalize('NFD').toLowerCase().replace(/[^a-z ]/g, '').replace(/ (jr|sr|ii|iii|iv)$/, '').replace(/ /g, '');
  const back = (n, from) => [...Array(n)].map((_, i) => from - i), rows = JSON.parse(readFileSync(path(`prospects_${year}`), 'utf8')).rows;
  const recruits = (await pool(back(5, S - 1), y => api(`recruiting/players?year=${y}&classification=HighSchool`), 3)).flat();
  const portal = (await pool(back(6, year), y => api(`player/portal?year=${y}`), 3)).flat().filter(t => t.eligibility !== 'Withdrawn');
  const [usage, ppa] = await Promise.all([api(`player/usage?year=${S}&excludeGarbageTime=true`), api(`ppa/players/season?year=${S}&excludeGarbageTime=true`)]);
  need(recruits.length > 5000 && portal.length > 3000 && usage.length > 500 && ppa.length > 500, `college data looks short: ${recruits.length}, ${portal.length}, ${usage.length}, ${ppa.length}`);
  const byId = Object.fromEntries(recruits.filter(r => r.athleteId).map(r => [r.athleteId, r])), use = Object.fromEntries(usage.map(u => [u.id, u.usage])), adv = Object.fromEntries(ppa.map(x => [x.id, x]));
  const out = rows.map(p => {
    const named = recruits.filter(r => key(r.name) === key(p.name)), town = r => p.home && key(p.home.split(',')[0]) === key(r.city);
    const loose = named.filter(r => town(r) || (!p.cid && key(r.committedTo) === key(p.school))), r = byId[p.cid] || (loose.length === 1 ? loose[0] : null), id = p.cid || r?.athleteId;
    // Transfers carry no player id, so only keep moves that link up, one after another, to the college he plays for now
    const mine = portal.filter(t => key(`${t.firstName} ${t.lastName}`) === key(p.name)), moves = []; let at = key(p.school), season = year;
    for (let t; at && (t = mine.filter(t => t.destination && key(t.destination) === at && key(t.origin) !== at && t.season <= season).sort((a, b) => b.season - a.season)[0]);) { moves.unshift([t.season, t.origin, t.destination]); at = key(t.origin); season = t.season - 1; }
    const leaving = mine.find(t => t.season === year && p.school && key(t.origin) === key(p.school));
    const o = { id: p.id };
    if (r?.stars) o.rec = [r.year, r.stars, r.ranking || 0];
    if (moves.length) o.moves = moves;
    if (leaving) o.portal = [(leaving.transferDate || '').slice(0, 10), leaving.destination || ''];
    const a = adv[id], u = use[id]; // only quarterbacks, runners and receivers have these
    if (a && u && ['QB', 'RB', 'WR', 'TE'].includes(p.pos)) { const same = ppa.filter(x => x.position === a.position && x.totalPPA?.all != null); o.adv = { share: num(u.overall * 100), pass: num((u.pass || 0) * 100), per: num(a.averagePPA.all), tot: num(a.totalPPA.all), rank: 1 + same.filter(x => x.totalPPA.all > a.totalPPA.all).length, of: same.length }; }
    return o;
  });
  const hit = out.filter(o => o.rec).length; need(hit >= rows.length * 0.6, `only ${hit} of ${rows.length} prospects matched a recruiting record`);
  save(file, { year, at: NOW, rows: out });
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
  await step('reviews', () => reviews(SEASON));
  await step('draft', () => draft(SEASON + 1));
  await step('prospects', () => prospects(SEASON + 1));
  await step('college data', () => college(SEASON + 1));
  await step('draft history', draftHistory);
  await step('pick trades', () => pickTrades(SEASON + 1));
  await step('combine', () => combine(SEASON + 1));
  // last season is finished: fetch each file once, then leave it alone
  const prev = SEASON - 1;
  for (const [file, fn] of [['schedule', schedule], ['standings', standings], ['players', players], ['player_weeks', playerWeeks], ['team_weeks', teamWeeks], ['reviews', reviews]]) {
    if (!existsSync(path(`${file}_${prev}`))) await step(`${file} ${prev}`, () => fn(prev));
  }
  if (!existsSync(path(`draft_${SEASON}`))) await step(`draft ${SEASON}`, () => draft(SEASON));
  if (!existsSync(path(`combine_${SEASON}`))) await step(`combine ${SEASON}`, () => combine(SEASON));
  await step('career', career);

  writeFileSync('data/meta.json', JSON.stringify({ generated_at: NOW, season: SEASON, current_week: current, updated, failures }));
  console.log(`Done — week ${current}${failures.length ? ` — FAILED: ${failures.join(', ')}` : ''}`);
  // Total failure should show red in GitHub Actions; partial failures are recorded in meta.json.
  if (failures.length > 6) process.exit(1);
}
main().catch(e => { console.error('Fatal:', e); process.exit(1); });
