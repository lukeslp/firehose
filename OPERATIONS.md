# Firehose operations

Production URL: `https://dr.eamer.dev/bluesky/firehose/` · Loopback service:
`127.0.0.1:5052` · Unit: `firehose.service` · Working tree:
`/home/firehose/servers/firehose` · Aggregate database:
`/home/firehose/servers/firehose/firehose.db`

Native systemd and the live Caddyfile are authoritative on the collection host. The legacy
`service_manager.py` / `sm` registry is not the production control plane.

The sample units assume a dedicated `firehose` user and group with a home
at `/home/firehose`. Set `FIREHOSE_NODE` to the absolute path of the Node
executable used to build the native dependencies. Review the paths and
environment files before installing any unit.

## Storage model

The service deliberately separates three different products:

| Data | Format | Default | Retention |
| --- | --- | --- | --- |
| Dashboard history | SQLite minute counts only | Always on | 48 hours |
| Filtered research corpus | SQLite `posts` rows | Off; operator collection windows | Operator-managed |
| Raw observatory event log | Rotated NDJSON.zst segments | Explicit opt-in | 24 hours and 2 GiB by default |
| Accessibility observatory state | SQLite + public-safe JSON snapshot | Separate timers | 5 GiB hard sampling envelope |

The public Socket.IO stream is never sampled. Filters affect only an individual
browser view. The browser keeps all posts received since page load and
virtualizes the feed cards, so scrollback grows without growing the rendered
DOM; a reload begins a new browser session. Raw archive pressure or failure
must not stop the public stream, English-tagged sentiment analysis, or aggregate history.

The dashboard's mood and sentiment panel use a rolling five-minute window of
posts explicitly tagged with an English BCP 47 language code. The analyzer is
the English AFINN lexicon bundled by `sentiment`; posts in all other languages
remain visible in the full stream and are marked `not scored`.

## Raw archive design

`RawArchiveRecorder` uses a separate Jetstream subscription from the public
display. This separation is important: cursor replay after a recorder restart
cannot flood the public UI with old events or double-count dashboard metrics.

Archive format v2 stores `app.bsky.feed.post` commit envelopes for create,
update, and delete operations, plus Jetstream v1 `account` and `identity`
markers. It ignores commits from unrelated collections. Deployed Jetstream v1
does not emit `sync` markers, so downstream state is deletion-responsive rather
than a perfect present-network mirror.
Segments are:

- NDJSON compressed by `zstd -3`;
- written as mode-0600 `.partial` files;
- sealed by atomic rename every 15 minutes or 128 MiB of raw input;
- accompanied by a JSON manifest containing counts, first/last cursor, byte
  sizes, timestamps, archive version/event kinds, and SHA-256;
- checkpointed only after a segment is sealed successfully;
- deduplicated across same-process reconnects, while downstream consumers must
  still be idempotent because Jetstream delivery is at-least-once.

Interrupted `.partial` files are never treated as sealed data. They count toward
the quota and age out under the same retention rule.

### Capacity basis

On 2026-09-02, an in-memory 29.61-second production sample measured:

- 1,386 post events;
- 822 raw bytes/event;
- 240 zstd bytes/event;
- 0.292 compressed/raw ratio;
- approximately 0.90 GiB/day at the observed event rate.

The first 15-minute production segment then sealed 47,482 events: 41.1 MB raw
became 11.5 MB zstd (0.279 ratio), or approximately 1.03 GiB/day if that rate
were sustained. Its zstd integrity, manifest SHA-256, and durable checkpoint
were verified while the next segment continued recording with zero drops.

This is a point-in-time measurement, not a permanent forecast. The byte quota
is the safety mechanism when traffic or payload sizes grow.

### Configuration

```dotenv
RAW_ARCHIVE_ENABLED=0
RAW_ARCHIVE_DIR=/home/firehose/firehose-data/raw
RAW_ARCHIVE_RETENTION_HOURS=24
RAW_ARCHIVE_MAX_BYTES=2147483648
RAW_ARCHIVE_MIN_FREE_BYTES=10737418240
RAW_ARCHIVE_ROTATE_MINUTES=15
RAW_ARCHIVE_SEGMENT_RAW_BYTES=134217728
RAW_ARCHIVE_QUEUE_BYTES=16777216
```

Production should set these in a mode-0600 environment file, not inline in the
systemd unit. `RAW_ARCHIVE_ENABLED=1` is the explicit opt-in. The default local
envelope retains about one day while preventing the spool from exceeding 2 GiB
or continuing when the filesystem has less than 10 GiB free.

### Archive status

The public-safe tRPC endpoint returns health metadata but never raw content or
the archive filesystem path:

```text
GET /api/trpc/firehose.archiveStatus
```

Important fields: `enabled`, `connected`, `recording`, `pausedReason`,
`sealedBytes`, `segmentCount`, `partialCount`, `eventsRecorded`,
`eventsDropped`, `lastEventAt`, `lastSealedAt`, and `resumeCursor`.

On the collection host, inspect the path directly without printing post content:

```bash
du -sh /home/firehose/firehose-data/raw
find /home/firehose/firehose-data/raw -type f -name '*.manifest.json' -print
```

## Off-host retention

Use separate machines for collection and backup. The sample units use the
`firehose` account and SSH alias `backup-host`. On that host, configure
`archive-host` for read access to sealed segments only. Install
`deploy/backup/firehose-archive-backup.sh` in the backup account’s `~/bin`.
Set `FIREHOSE_BACKUP_VOLUME` to the mounted backup volume on that machine
or mount it at `/Volumes/Backup`. Set `FIREHOSE_SOURCE_HOST` if you use
a different SSH alias. The script checks the mount and available space first.

Keep timers disabled until a manual backup, audit and restore drill succeed.
Use the script’s `audit` and `restore-drill` arguments for the latter checks.
Verify the remote account, SSH configuration, retention and permissions on
both hosts before enabling scheduled transfers.

## Accessibility observatory

`observatory/publisher.py` is isolated from `firehose.service`. Ingest runs on
sealed, checksum-verified archive-format-v2 segments every 15 minutes; publish
runs daily at 03:15 UTC. A corrupt or missing segment aborts the run before any
later segment is checkpointed. Archive-format-v1 segments are acknowledged but
excluded so the longitudinal series begins as a clean deployment epoch.

The publisher stores exact create-time aggregates, a seven-day 128-bit event
fingerprint ledger, and up to 5,000 deterministic bottom-k candidates per UTC
day. After two complete correction days have elapsed, it promotes at most 2,000
descriptions per day and discards the rest. Post-deletion and inactive-account
markers remove matching sample rows and trigger a monthly shard replacement;
historical aggregate observations are not rewritten.

New samples require a successful ingest with a v2 cursor through the current
UTC midnight and no pending sealed manifests. A failed segment must be
restored and ingested even if it has aged out of the local spool. Until then,
publication can still remove descriptions from previously released shards.

Public export is allowlisted. It excludes post text, image bytes and URLs,
CIDs, raw records, DIDs, and handles. Author IDs are keyed, month-scoped
pseudonyms—not anonymous identifiers. A 5 GiB local cap pauses new row sampling
while aggregates continue. A separate 2 GiB Hugging Face repository ceiling
stops new sample shards while local sampling, aggregate uploads, and deletion
rewrites continue.

Install and verify without enabling timers:

```bash
bash observatory/install-venv.sh
observatory/.venv/bin/python -m unittest -v observatory/test_publisher.py
install -d -m 0700 /home/firehose/firehose-data/observatory
install -m 0600 deploy/firehose-observatory.env.example /etc/dreamer/firehose-observatory.env
```

The `/etc/dreamer` install and systemd unit install require operator privileges.
Hugging Face authentication comes from the service account; never put a
token in the example environment file or a unit. Before enabling publication,
run an ingest and a dry-run publish, inspect only aggregate/schematic output,
and confirm the dataset account with a non-secret identity check.

Expected units:

```text
firehose-observatory-ingest.service
firehose-observatory-ingest.timer
firehose-observatory-publish.service
firehose-observatory-publish.timer
firehose-observatory-readiness.service
firehose-observatory-readiness.timer
```

The publisher runs at 03:15 UTC. The readiness verifier follows at 04:00 UTC
and writes mode-0600 JSON reports beneath
`/home/firehose/firehose-data/observatory/readiness/`. It downloads every
artifact from one immutable Hugging Face revision, requires exact agreement
between the remote manifest and local `published_files` ledger, validates the
latest complete month's Parquet schemas, counts, and checksums, compares stable
aggregate fields to local SQLite state, rejects descriptions newer than the
two-complete-day correction window, and probes both public browser routes.

Run the verifier without `--require-complete` during the initial partial day.
Once the first complete UTC date is due, the timer uses `--require-complete` so
a missing publication fails visibly:

```bash
observatory/.venv/bin/python observatory/readiness.py
observatory/.venv/bin/python observatory/readiness.py --require-complete
```

When enabled, the archive integrity audit runs daily at 04:30 UTC and the
restore drill runs Sundays at 05:00 UTC. Both execute the same backup script
used by the hourly backup, so mount and free-space checks apply consistently.

Rollback is independent of the dashboard: disable the observatory timers and
remove the Caddy alias. The live stream and raw archive continue unchanged.

The storage-tier responsibilities, first-publication gate, 72-hour observation
window, and encrypted-cloud decision gate are in
[`docs/storage-readiness.md`](docs/storage-readiness.md).

## Routine checks

```bash
systemctl is-active firehose
systemctl show firehose -p MainPID -p ActiveEnterTimestamp -p WorkingDirectory
ss -lntp | grep ':5052'
curl -sS http://127.0.0.1:5052/
curl -sS https://dr.eamer.dev/bluesky/firehose/
df -h /home/firehose
du -sh /home/firehose/servers/firehose/firehose.db*
```

Query counts without exposing post text:

```bash
sqlite3 /home/firehose/servers/firehose/firehose.db \
  "select 'posts', count(*) from posts union all select 'minutes', count(*) from statsMinute;"
```

The `posts` count may legitimately be zero. Minute tables should continue to
grow while the public stream is running.

## Collection controls

The filtered SQLite research corpus is separate from the full raw archive.
Controls are authenticated-admin or direct-loopback only:

```bash
./scripts/start-collection.sh [window-name]
./scripts/stop-collection.sh
```

Collection filters currently retain likely-English, original, 10–500-word
posts with bounded link/mention saturation. Pausing collection does not pause
the dashboard, aggregate history, or raw recorder.

## Build and deploy

```bash
pnpm check
pnpm test
pnpm build
```

`dist/public` must be reproducible from `client/src`; there is no supported
post-build bundle patch. Before replacing production artifacts:

1. Capture the current `dist/public`, `dist/index.js`, source files, and unit
   definition in a timestamped rollback directory.
2. Build in an isolated worktree.
3. Compare the clean build with the live page at desktop and mobile widths.
4. Copy the verified build into the live working tree without deleting runtime
   data.
5. Restart `firehose.service` and probe loopback/public HTTP, Socket.IO, tRPC
   history, archive status, and the public security boundary.

The production runtime is pinned in `start.sh` to the Node installation whose
ABI matches `better-sqlite3`. A different Node major can make the service fail
before it binds its port.

## Failure behavior

- `pausedReason: archive byte quota reached`: retention could not reduce the
  spool below its hard cap. The dashboard continues; inspect sealed/partial
  sizes and destination capacity.
- `pausedReason: minimum free disk floor reached`: free space is below the
  configured floor. Do not lower the floor casually. Both capacity pauses
  (this one and the quota pause) clear on their own within a minute of space
  returning, as of PR #2. Before that, they lasted until a restart: the
  archive was silent from Sept 27 to Nov 2, 2026 while the collection host had recovered
  to 21 GB free.
- `pausedReason: writer error`: zstd or the filesystem failed. Preserve the
  `.partial` file, fix the cause, then restart after checking capacity.
- `eventsDropped > 0`: raw archive completeness is not guaranteed for the
  current run. After a capacity pause the recorder reconnects from the last
  sealed cursor. Check the service journal for `[RawArchive] Coverage gap`
  if no checkpoint was available or replay skipped the first missed cursor.
- No dashboard posts: check `connected`, `lastEventAt`, service logs, and the
  upstream Jetstream connection. Do not infer a database problem; the display
  does not depend on raw rows. On Oct 14, 2026 at 16:30 UTC, both Jetstream
  sockets went silent without closing and stayed `OPEN` until the Nov 2
  restart, because the watchdog only checked socket state. Since PR #4, a
  socket silent for a minute is replaced and logs `Watchdog restarting a silent
  stream`. The per-minute `[Filtering] Stats` lines are the quickest sign the
  main feed is alive.

Use graceful systemd restarts. Do not remove SQLite WAL/SHM files or raw archive
partials while the service is running.
