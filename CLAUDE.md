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

## Data traps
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
