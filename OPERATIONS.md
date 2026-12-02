# Firehose operations

I keep the dashboard, archive, and publisher separately configurable. The files
in `deploy/` are examples, not a record of a live deployment. They assume a
`firehose` service account, source at `/opt/firehose`, data at `/var/lib/firehose`,
and environment files at `/etc/firehose`. Adapt these paths, create writable
directories with mode 0700, and configure the account before installing units.
The examples bind loopback port 5052. Build with `VITE_BASE_PATH` matching the
public proxy prefix as described in the README, and forward WebSocket upgrades
while stripping the prefix. `NODE_BINARY` can select an absolute Node executable.

Local defaults use `./raw-archive` and `./observatory-state` from the working
directory. The example units set explicit data paths. Set `OBSERVATORY_STATE_DIR`
in the dashboard environment to read the publisher's `public-snapshot.json`,
or override the exact file with `OBSERVATORY_SNAPSHOT_PATH`.

## Storage model

The service deliberately separates four data products:

| Data | Format | Default | Retention |
| --- | --- | --- | --- |
| Dashboard history | SQLite minute counts only | With `DATABASE_URL` set | 48 hours |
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

### Configuration

```dotenv
RAW_ARCHIVE_ENABLED=0
RAW_ARCHIVE_DIR=/var/lib/firehose/raw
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

Inspect the configured archive path without printing post content:

```bash
du -sh /var/lib/firehose/raw
find /var/lib/firehose/raw -type f -name '*.manifest.json' -print
```

## Off-host retention

`deploy/firehose-archive-backup.sh` is a macOS backup-host example. It requires
`ssh`, `rsync`, `plutil`, and `shasum`; the source host requires GNU `find`.
Configure these variables on the backup host before running it:

```bash
export FIREHOSE_BACKUP_SOURCE_HOST=source-host
export FIREHOSE_BACKUP_SOURCE_DIR=/var/lib/firehose/raw
export FIREHOSE_BACKUP_MOUNT=/Volumes/Backup
export FIREHOSE_BACKUP_DEST_DIR=/Volumes/Backup/firehose/raw
bash deploy/firehose-archive-backup.sh backup
```

Use a dedicated destination beneath the mount point. The script resolves both
paths before checking containment, rejects the mount root and symlink escapes,
and uses the resolved destination for all operations. It refuses an unmounted
destination or less than 100 GiB of free space by default. Source
paths must be absolute and contain only letters, digits, underscores, dots,
hyphens, and slashes. Only sealed segments and manifests are copied; partials
and the mutable checkpoint stay on the recorder host. Transfers are additive
and each new pair is verified by byte count and SHA-256. Backup mode applies
30-day retention within the dedicated destination.

`audit` rechecks destination checksums and source inventory. `restore-drill`
also copies and verifies the newest sealed pair in a temporary directory.
Neither mode applies retention. The archive units use the placeholder SSH alias
`backup-host` and `/usr/local/bin/firehose-archive-backup.sh`; configure that
remote command to supply the variables above before installing the units.
Choose the source and backup hosts for the deployment and keep their inventory
and SSH configuration outside the repository.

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

Public export is allowlisted. It excludes post text, image bytes and URLs,
CIDs, raw records, DIDs, and handles. Author IDs are keyed, month-scoped
pseudonyms, not anonymous identifiers. A 5 GiB local cap pauses new row sampling
while aggregates continue. A separate 2 GiB Hugging Face repository ceiling
stops new sample shards while local sampling, aggregate uploads, and deletion
rewrites continue.

Install and verify without enabling timers:

```bash
bash observatory/install-venv.sh
observatory/.venv/bin/python -m unittest -v observatory/test_publisher.py
install -d -m 0700 /var/lib/firehose/observatory
install -m 0600 deploy/firehose-observatory.env.example /etc/firehose/firehose-observatory.env
```

The `/etc/firehose` install and systemd unit install require operator privileges.
Configure Hugging Face authentication separately for the service account; keep
credentials out of example environment files and units. Before enabling publication,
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
`/var/lib/firehose/observatory/readiness/`. It downloads every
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

The archive integrity audit runs daily at 04:30 UTC. The sealed-segment restore
drill runs Sundays at 05:00 UTC. Both execute the same configured backup-host command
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
df -h /var/lib/firehose
du -sh /opt/firehose/firehose.db*
```

Query counts without exposing post text:

```bash
sqlite3 /opt/firehose/firehose.db \
  "select 'posts', count(*) from posts union all select 'minutes', count(*) from statsMinute;"
```

The `posts` count may legitimately be zero. Minute tables should continue to
grow while the public stream is running.

## Collection controls

The filtered SQLite research corpus is separate from the full raw archive.
Controls are authenticated-admin or direct-loopback only:

```bash
PORT=5052 ./scripts/start-collection.sh [window-name]
PORT=5052 ./scripts/stop-collection.sh
```

The helper scripts default to port 3000; set `PORT` to match the server.
For statistics in a custom database, also set `DATABASE_URL` to its path.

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

`start.sh` uses `NODE_BINARY` when set and otherwise uses `node` on `PATH`.
Select the same Node major used to install `better-sqlite3`. A different Node
major can make the service fail before it binds its port.

## Failure behavior

- `pausedReason: archive byte quota reached`: retention could not reduce the
  spool below its hard cap. The dashboard continues; inspect sealed/partial
  sizes and destination capacity.
- `pausedReason: minimum free disk floor reached`: free space is below the
  configured floor. Do not lower the floor casually. Both capacity pauses
  (this one and the quota pause) clear on their own within a minute of space
  returning.
- `pausedReason: writer error`: zstd or the filesystem failed. Preserve the
  `.partial` file, fix the cause, then restart after checking capacity.
- `eventsDropped > 0`: raw archive completeness is not guaranteed for the
  current run. Jetstream cursor replay may recover recent gaps if still inside
  the provider's lookback window.
- No dashboard posts: check `connected`, `lastEventAt`, service logs, and the
  upstream Jetstream connection. Do not infer a database problem; the display
  does not depend on raw rows. A socket silent for a minute is replaced and
  logs `Watchdog restarting a silent stream`. The per-minute `[Filtering] Stats`
  lines help confirm that the main feed is alive.

Use graceful systemd restarts. Do not remove SQLite WAL/SHM files or raw archive
partials while the service is running.
