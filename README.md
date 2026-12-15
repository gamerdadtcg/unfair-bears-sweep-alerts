# opensea-sweep-alerts

Free Discord alerts when anyone buys **5 or more NFTs in one transaction** (a sweep) on **any OpenSea collection, on any chain OpenSea supports** (Ethereum, Base, Arbitrum, Robinhood Chain, Solana, and the rest of the 28 chains).

It runs on a GitHub Actions cron every 5 minutes, polls OpenSea API v2 `GET /events?event_type=sale&after=...`, groups sale events by chain + tx hash + buyer, and posts an embed for each group at or above the threshold.

## Cost: $0
- Public repo = unlimited free GitHub Actions minutes. (A private repo gets 2,000 min/month; a 5 minute cron is about 8,600 runs/month at 1 min minimum each, so private would need a schedule of about every 20 minutes to fit.)
- OpenSea API: free tier key.
- Dedupe/cursor state: Actions cache (no database, no commits).
- USD prices: Coinbase public spot API, no key.

## Setup
Repo secrets (Settings > Secrets and variables > Actions):
- `OPENSEA_API_KEY`
- `DISCORD_WEBHOOK_URL`

Until both exist the workflow skips itself quietly.

## Config (easy knobs)
Edit `config.json`, or set a repo **Variable** with the same effect without a commit:

| config.json | Variable | Default | Meaning |
|---|---|---|---|
| `minNfts` | `SWEEP_MIN_NFTS` | 5 | NFTs in one tx to count as a sweep |
| `chains` | `SWEEP_CHAINS` | all | allow list, e.g. `robinhood,base,ethereum` |
| `excludeChains` | `SWEEP_EXCLUDE_CHAINS` | none | block list |
| `minTotalUsd` | `SWEEP_MIN_TOTAL_USD` | 0 (off) | skip cheap sweeps |
| `maxAlertsPerRun` | `SWEEP_MAX_ALERTS` | 8 | spam cap per 5 min run, biggest first, plus a one line "+N more" note |
| `countMode` | | `unique` | `unique` distinct NFTs, or `quantity` (counts ERC1155 copies) |
| `sameCollectionOnly` | | false | only count NFTs from one collection per tx |
| `ignoreZeroValue` | | true | skip 0 price transfers |
| `excludeCollections` | `SWEEP_EXCLUDE_COLLECTIONS` | none | collection slugs to ignore |

Look and wording live in `style.json`: embed colors (`color`, per-tier `tiers[].color`), titles, taglines, field labels, footer. The webhook's own name and avatar are used (`username`/`avatarUrl` left empty on purpose).

## Commands
```
npm test                       # offline tests against a fake OpenSea and fake Discord
OPENSEA_API_KEY=... node src/run.mjs --dry-run     # print embeds, post nothing
OPENSEA_API_KEY=... node src/run.mjs --estimate 24 # how many alerts last 24h would produce
node src/run.mjs --test        # post ONE alert labeled TEST from the latest real sweep
```
Actions tab > sweep-alerts > Run workflow also supports `dry-run` and `estimate`.

## Notes
- GitHub cron is best effort and can lag a few minutes. State uses an overlap window plus a sent list so nothing double posts.
- GitHub pauses scheduled workflows in public repos after 60 days with no repo activity. The workflow re-enables itself each run as a keepalive; if alerts ever stop, press Enable on the Actions tab.
- If bundle orders are sold as one price, payment is counted once per `order_hash` so totals are not inflated.
- The webhook URL and API key are never printed or committed.

## Daily mint list (second bot, same repo)
`.github/workflows/mints.yml` posts one list a day to its own webhook (secret `DISCORD_MINTS_WEBHOOK_URL`): mints live today (first stage started in the last 48 hours, or starts later today in Pacific time) and mints starting tomorrow, across all chains. Anything that started more than 48 hours ago is skipped.
- Sources (merged, deduped by chain + contract, OpenSea drops win):
  1. OpenSea drops calendar: `GET /drops?type=upcoming|featured|recently_minted` + `GET /drops/{slug}` (SeaDrop and Studio drops, includes tomorrow).
  2. OpenSea mint activity: newest `GET /events?event_type=mint` (about 30 pages), grouped per collection, junk filtered (LP positions, certificates, quest badges, NSFW, collections with fewer than 3 unique minters), ranked by unique minters (x2 if the collection is under 7 days old). Covers every OpenSea chain including Robinhood Chain, Base and BNB Chain. Price is read from a real mint transaction over public RPCs (`data/rpcs.json`). Mint link is the collection's own website when it has one, else its OpenSea page.
  3. Highlight.xyz recent mints (`api.highlight.xyz/collection/discover?sort=recent`, keyless), link is the Highlight mint page.
  4. Magic Eden launchpad (`/v2/launchpad/collections`, Solana). Currently returns no new launches, kept because it is harmless.
  A source that errors is logged and skipped, the others still post. Everything not from the OpenSea drops calendar is tagged DYOR unless OpenSea marks the collection verified.
- Tried and not usable: mint.fun (bot-check page), Zora (old API gone, new API is coins only), Magic Eden EVM (endpoints return 400 or 503 without a key).
- Runs at 9 AM PT (crons at 16:00 and 17:00 UTC cover PDT and PST, plus a 19:30 UTC retry). A once per day guard (cache key `mints-posted-YYYY-MM-DD`) makes extra triggers no-ops. The sweep workflow also dispatches it if it has not posted yet today (after 9 AM PT, at most once an hour). Set repo Variable `MINTS_TRIGGER=off` to disable that.
- Config and look: `mints-config.json` (cap per section, fresh window, chain filters, colors, footer, labels).
- `node src/mints.mjs --dry-run` prints the messages without posting. The mints bot never uses the sweeps webhook.
- Age rule (Travis: "dont show any mints older then 2 days"): a live entry is only shown if its mint started within the last 48 hours (`freshHours`). OpenSea drops use the first stage start, the activity feed uses the OpenSea collection `created_date`, Highlight uses the collection `createdAt`, Magic Eden uses `launchDatetime`. A live entry whose age cannot be determined is dropped. Upcoming drops in STARTING TOMORROW are not affected.
- Highlight uses its keyless `discover?sort=recent` feed plus each collection's detail (createdAt, live mint sale) instead of trending.
- Limit: the activity feed samples the newest ~6000 mint events (about 15 minutes), so very slow mints may be missed. "Starting tomorrow" only comes from OpenSea drops and Magic Eden, since open mints on other sites have no public calendar.
