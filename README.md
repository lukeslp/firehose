# Bluesky Firehose

A real-time Bluesky analytics dashboard. It reads the Jetstream WebSocket and shows a live post feed, sentiment analysis, rate tracking, and a rolling sentiment timeline.

**[Open the live dashboard.](https://dr.eamer.dev/bluesky/firehose/)**

<img width="2250" height="1424" alt="Bluesky Firehose dashboard showing a live post feed, stream controls, and sentiment analytics." src="https://github.com/user-attachments/assets/dfd16755-0a5c-45d7-8fce-bcac5583c493" />

## What it does

- **Live post feed** from Bluesky's Jetstream WebSocket; English-tagged posts carry sentiment and other languages remain unscored
- **Rolling English sentiment** using the AFINN lexicon, with a five-minute mood signal and up to 48 hours of history
- **Full-rate public stream** with no default sampling
- **Historical timelines** for event rate, sentiment, languages, content types, and moderation labels
- **Keyword and sentiment filters** that affect only the viewer's feed
- **SQLite persistence** for 48 hours of lightweight minute aggregates
- **Optional raw archive** as bounded, rotated NDJSON.zst segments with cursor recovery; separate from the filtered research corpus
- **Accessibility pulse and observatory** with exact image-description coverage, declared-language aggregates, and a delayed deterministic description sample

## Quick start

I use Node.js 24 and pnpm 10.4.1 (the version pinned in `package.json`).
The locked Vite version requires Node 20.19+ or 22.12+; the native SQLite
dependency supports Node majors 20, 22, 23, and 24. Keep the Node major the
same for installation, builds, and runtime. The optional raw archive also
requires `zstd` on `PATH`.

```bash
git clone https://github.com/lukeslp/firehose.git
cd firehose
pnpm install
cp .env.example .env
pnpm dev
```

Open `http://localhost:3000/` (or the port printed by the server if 3000 is busy).
The firehose starts automatically and requires an internet connection to Bluesky.
The example enables SQLite minute history with `DATABASE_URL=./firehose.db`;
without that variable, aggregate history is not persisted.

<img width="2616" height="1410" alt="Bluesky Firehose dashboard showing the sentiment timeline, post feed, and stream statistics." src="https://github.com/user-attachments/assets/bb32286f-ce01-4066-ba8b-51408ece0d1e" />

## Stack

**Frontend**: React 19, Recharts, shadcn/ui (Radix), Tailwind CSS 4, Socket.IO client

**Backend**: Express, tRPC, Drizzle ORM + SQLite, Socket.IO, `sentiment` (NLP)

**Build**: Vite, esbuild, pnpm

`client/src/components/ui/` contains third-party shadcn/ui components built on
Radix. `patches/wouter@3.7.1.patch` modifies the third-party Wouter router.
These components and packages retain their upstream licenses.

## How it works

```
Bluesky Jetstream WebSocket
  → FirehoseService (English AFINN sentiment + feature extraction)
    ├→ In-memory stats (real-time)
    ├→ SQLite minute aggregates (when configured, 48-hour retention)
    ├→ Filtered raw-post corpus (operator-controlled, off by default)
    └→ Socket.IO broadcast
         → React Dashboard

Separate resumable Jetstream connection (optional)
  → RawArchiveRecorder
    → post commits plus account/identity markers
    → 15-minute archive-format-v2 NDJSON.zst segments
    → atomic manifests + durable cursor checkpoint
    → 24-hour / 2 GiB local safety envelope by default

Sealed format-v2 segments (separate Python publisher)
  → exact daily accessibility aggregates
  → 48-hour correction window and bottom-k sample
  → atomic public dashboard snapshot
  → monthly Parquet shards on Hugging Face
```

The server connects to `wss://jetstream2.us-east.bsky.network`, analyzes explicitly English-tagged posts with the bundled AFINN lexicon, persists aggregate minute buckets every 10 seconds when SQLite is configured, broadcasts statistics every second, and forwards every received post to connected clients. Posts in every language remain in the unsampled public stream; non-English and untagged posts are marked unscored rather than treated as neutral.

## Environment

```bash
PORT=3000               # Server port (default: 3000)
DATABASE_URL=./firehose.db
RAW_ARCHIVE_ENABLED=0   # Explicit opt-in
RAW_ARCHIVE_DIR=./raw-archive
RAW_ARCHIVE_RETENTION_HOURS=24
RAW_ARCHIVE_MAX_BYTES=2147483648
RAW_ARCHIVE_MIN_FREE_BYTES=10737418240
```

## Production

```bash
pnpm build && pnpm start
```

The default public path is `/`, so this also works as a standalone server at
`http://localhost:3000/` with the quick-start environment. To publish under a prefix, build with that path:

```bash
VITE_BASE_PATH=/bluesky/firehose/ pnpm build
pnpm start
```

`VITE_BASE_PATH` must start and end with `/`. It controls assets, client routes,
tRPC, and Socket.IO URLs at build time. Configure the reverse proxy to strip
that prefix before forwarding HTTP and WebSocket requests to the server. The
server endpoints remain `/api/trpc`, `/api/oauth/callback`, and `/socket.io`.
Changing the prefix requires a new build. See [operations](OPERATIONS.md) for
the generic deployment examples.

## Checks and limits

```bash
pnpm check
pnpm test
pnpm build
python3 -m unittest discover -s observatory -p 'test_*.py' -v
```

Sentiment scores cover explicitly English-tagged posts only. Browser scrollback
grows until reload, and the server retains only 48 hours of minute history.
Raw archival and the separate Python publisher require explicit configuration;
the observatory shows a waiting state until a public snapshot exists. Python
observatory code requires Python 3.11+; some tests need `zstd`, PyArrow, and the
publisher dependencies listed in `observatory/requirements.txt`.

## tRPC endpoints

All at `/api/trpc`:

| Endpoint | Description |
|----------|-------------|
| `firehose.startStream` | Start Jetstream connection (admin or direct loopback only) |
| `firehose.stopStream` | Stop Jetstream connection (admin or direct loopback only) |
| `firehose.stats` | Current statistics |
| `firehose.recentPosts` | Last 100 posts |
| `firehose.archiveStatus` | Raw archive health and byte counts; never returns content or filesystem paths |
| `firehose.exportCSV` | Raw corpus CSV (admin or direct loopback only) |
| `stats.timeline` | Persisted minute event-rate and sentiment history |
| `stats.timelineByLanguage` | Persisted minute language trends |
| `stats.timelineForLanguage` | Persisted minute history for one base language, including regional tags |
| `stats.timelineByContentType` | Persisted minute content-type trends |
| `stats.timelineByLabel` | Persisted minute moderation-label trends |
| `stats.accessibilityTimeline` | Exact image-description counts from the bounded 48-hour minute history |
| `stats.accessibilityDaily` | Public-safe longitudinal daily aggregates from the atomic publisher snapshot |
| `stats.accessibilityLanguages` | Public-safe declared-language aggregate coverage |
| `stats.observatoryStatus` | Redacted freshness, coverage, and publication state |
| `stats.hourly` | Hourly time-series |
| `stats.languages` | Language distribution |
| `stats.hashtags` | Hashtag trends |

## Socket.IO events

Connect to `/socket.io`:

- `post` - emitted for every processed post (not sampled)
- `stats` - every 1 second, always full accuracy

## Accessibility Observatory

The same observatory page is designed to be served at
`/accessibility/` relative to the configured public base path, with an optional
`/downloads/bluesky-alt-text/` proxy alias. The live
dashboard process reads only `public-snapshot.json`; it never opens publisher
SQLite state and never exposes sampled descriptions through tRPC.

The publisher lives in `observatory/`, with pinned PyArrow and Hugging Face
dependencies. Its local state defaults to
`./observatory-state` (override with `OBSERVATORY_STATE_DIR`). See `OPERATIONS.md` before enabling
its ingest, publish, or readiness timers. The daily readiness verifier pins one
Hugging Face revision, checks manifest-to-ledger equality, Parquet schemas,
checksums and row counts, correction-window withholding, and both public browser
routes.

## License

[MIT](LICENSE).
