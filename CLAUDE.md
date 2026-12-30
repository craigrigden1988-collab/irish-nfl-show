# Irish NFL Show Database

Internal show-prep tool for the Irish NFL Show, used by about 7 people. Owner: Craig Rigden.
Live at https://irish-nfl-show.pages.dev. Pushing to `main` deploys it (Cloudflare Pages, build command `exit 0`, output `/`).

## Rules
- `index.html` is the whole app: one static file, vanilla JS, no framework, bundler or build step.
- Keep the footer credit.
- Talking points are always worked out from data. Never add hand-written or guessed facts.

## How it works
- `.github/workflows/fetch-nfl-data.yml` runs `scripts/fetch-nfl-data.mjs` (every 4 hours Sep–Feb, daily otherwise) and commits `/data/*.json`. Needs Settings > Actions > Workflow permissions = Read and write.
- The app reads `/data/*.json`. The only other calls are ESPN's scoreboard (live scores) and Open-Meteo (weather, falling back to ESPN's).
- **There is no Worker.** ESPN lets browsers read the scoreboard from any site. It does not for depth charts, so those are fetched by the script. Anything new that the browser can't read directly belongs in the script too.
- The old `irish-nfl-worker` address now runs code for www.irishnflshow.com. Don't deploy over it.
- Tables are `{cols, rows}`; `load()` turns them into objects.
- A failed source keeps its previous file and is listed in `meta.json` `failures`, which the footer shows.
- Season = the year it starts; it flips on 1 September. The app takes season and week from `meta.json`, never from the calendar year (that broke every January).
- Weeks 19–22 are wild card, divisional, conference, Super Bowl. ESPN's postseason week 4 is the Pro Bowl.

## Reviews, Super Bowl and draft
- `reviews_YYYY.json`: one entry per finished game, built from nflverse play-by-play (arrives overnight). Turnover counts are corrected from `team_weeks_*`. Explosive = 20+ yard pass or 10+ yard run. A finished game's page becomes the review; `#review/2026-16` is the whole week.
- `#shows` (Show Planner), `#superbowl`, `#draft`, `#draft/NYG`, `#draft/NFC East`.
- Draft year = `SEASON() + 1`. ESPN's draft data can't be read by a browser, so the script saves it; the workflow has extra 15-minute runs on draft nights.
- **Every spring:** update the draft-night dates in the workflow, and `EVENTS` in `index.html` (Super Bowl and draft dates and venues). `OUR_TEAMS` in `index.html` says who supports whom.
- `pick_trades.json` only runs to its `through` date. Show it as recorded trades, never as "who owns what".
- The projected order uses record, then strength of schedule, and lists each team's own pick.

## Data traps
- ESPN gives games without a set time a made-up one (`timeValid: false`): show "TBC". It also gives most IR players a stock mid-February return date: don't show it.
- Contract expiry data was checked and is wrong for players who signed extensions, so there is no free agents list.
- nflverse renames columns. The script checks they exist and fails that step rather than writing zeros.
- nflverse uses LA/WAS and old franchise codes; ESPN uses LAR/WSH. Everything is converted to ESPN's.
- `players_*.json` totals cover the whole season, including a traded player's old club. For "this team's leaders" use `teamPlayers()`.
- ESPN's `/teams/XX/injuries` always answers `{}`. Use the league-wide `/injuries`, and drop "Active" (healthy players with a news blurb).
- `games.json` spread: positive = home favoured. ESPN's scoreboard spread is the opposite sign.
- Career totals start in 1999. `career.json` is rebuilt only when a season completes.
- The records list in `index.html` is kept by hand; check it each spring.

## Local storage
IndexedDB `irishNflShowDB` v5: `notes`, `pinned`, `meta` (theme). Notes are per browser; people share them with the notes file on Show Notes. Don't rename these stores.

## Run it locally
`node scripts/fetch-nfl-data.mjs`, then serve the folder with any static server and open it.

## Ideas not done
- Password: Cloudflare Access (email PIN, free up to 50 users).
- Shared notes: would need Cloudflare KV or D1 behind Access.
- PFF grades from a CSV export.
