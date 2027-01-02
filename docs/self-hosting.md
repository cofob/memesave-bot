# Self-hosting

Memesave runs as one Node 26 service. The process serves the web app. Zip import, export, thumbnails and analysis use local Go child processes with a private loopback callback listener. The scraper, cobalt and tiktok-sync run separately. Use the same public HTTPS origin as the Worker to keep signed URLs, sessions and OAuth clients working.

## Build and run

Use a release archive for `x86_64` or `aarch64`. Verify it with `sha256sum -c SHA256SUMS --ignore-missing` and extract into an empty directory. Install Node 26, FFmpeg and ffprobe on the server. Keep the archive's directory layout. [Releases](https://github.com/cofob/memesave-bot/releases)

To build the archive from a checkout, install Go and run the same commands as CI.

    bun install --frozen-lockfile
    npm run build:native
    sh scripts/build-helpers.sh
    sh scripts/package-native.sh

Run `node dist/native.mjs` as a dedicated systemd user, with an absolute `WorkingDirectory`, an `EnvironmentFile` readable only by the service operator, and `UMask=0077`. Use `KillMode=mixed`, `TimeoutStopSec=100s` and `Restart=on-failure`. Systemd must stop the full control group if the service fails to finish. Use a single writable state directory on local storage. It contains `memesave.sqlite`, `oauth.sqlite`, `queue.sqlite` and `helpers.sqlite`. Take consistent backups of SQLite, including WAL state, along with S3 and Qdrant.

The container uses the same bundle. To import a D1 dump into its volume, give UID 10001 read access to the dump, mount it read-only and use the `import` command.

    docker run --rm -v memesave:/data -v "$PWD/dump.sql:/dump.sql:ro" ghcr.io/cofob/memesave-bot:VERSION import /dump.sql

Standard releases publish full version, major/minor and `latest` tags for each image. Release candidates publish only their full version tag. Set the intended visibility of all three packages on GitHub after their first publication. [GitHub Container registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)

Point nginx at the configured listen socket and use `GET /healthz` for liveness. Forward WebSocket upgrades for `/app/live/`. Set `client_max_body_size 100m` and allow at least 60 seconds for webhook responses. If forwarding a client IP, overwrite the configured header at nginx with the verified client address. Restrict direct access to the service socket. Configure egress controls on scraper and cobalt as well, since those services fetch links on users' behalf.

| Setting | Purpose |
| --- | --- |
| `HOST`, `PORT` | Bind address and port. Defaults are `127.0.0.1` and `8080`. |
| `PUBLIC_URL` | Public HTTPS origin for links, redirects and OAuth. |
| `STATE_DIR` | Writable SQLite state directory. Default is `./state`. |
| `APP_DIR`, `HELPERS_DIR` | Override the built web assets and helper paths. |
| `PROXY_IP`, `PROXY_CLIENT_IP_HEADER` | Optional trusted peer IP and single IP header name. Set both. |
| `READ_ONLY` | Set to `1` to suspend writes, consumers and scheduled work. |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION` | Path-style S3 endpoint and bucket. Default region is `us-east-1`. The presigned endpoint must be reachable by OpenRouter's batch image fetchers. |
| `QDRANT_URL`, `QDRANT_COLLECTION` | Qdrant HTTP endpoint and collection. Default collection is `memesave-memes`. Use Qdrant 1.18 or later. |
| `ADMIN_ID`, `STORAGE_CHAT_ID` | Bootstrap Telegram admin and optional storage chat. The bot must be an admin of that chat. |
| `SCRAPER_URL`, `COBALT_URL` | Scraper and optional cobalt service URLs. |
| `BTCPAY_URL`, `BTCPAY_STORE_ID`, `BTCPAY_USDT` | Existing payment server, store and optional USDt networks. |
| `MEDIA_URL` | Optional fallback public origin for media links. Clear old Worker-specific URLs at cutover. |

Required secrets are `BOT_TOKEN`, `WEBHOOK_SECRET`, `TG_CLIENT_SECRET`, `OPENROUTER_API_KEY`, `ENCRYPTION_KEY`, `SCRAPER_API_KEY`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`. Optional integrations use `QDRANT_API_KEY`, `BTCPAY_API_KEY`, `BTCPAY_WEBHOOK_SECRET` and `COBALT_API_KEY`. Keep the original `ENCRYPTION_KEY`. It protects existing user keys, session and media signatures, and helper callbacks.

The service runs the existing 15-minute cron. It also deletes expired OAuth entries and checks S3 once per hour for objects and incomplete uploads older than seven days under `tmp/`. Grant S3 access to list objects and multipart uploads, read and write objects, complete and abort multipart uploads, and delete objects. Native queues use at-least-once delivery. Exhausted retries remain in `queue.sqlite` under `memesave-dlq` or `memesave-tgupload-dlq`. Unfinished native helper jobs resume after restart within their restart budget.

## Cutover

1. Set up the new bucket, Qdrant, nginx, certificates, systemd environment and helper binaries. Pre-copy R2 while the Worker still runs. Use configured rclone remotes and keep object keys and HTTP metadata.

       rclone copy r2:SOURCE_BUCKET s3:TARGET_BUCKET --metadata

2. Let the Cloudflare queues and active zip, export, and analysis jobs drain. Inventory incomplete uploads, delayed jobs and the dead-letter queue. Apply `READ_ONLY=1` to the Worker. Confirm that the write paths return HTTP 503 with `Retry-After` and wait for in-flight work to finish. Confirm the queues and helper jobs are drained before taking the final snapshot. If there are pending jobs, drain them before freezing again or record them for reconciliation. The queue bodies and Durable Object state are outside the D1, KV and vector exports. Cloudflare consumers defer queued messages for one hour per retry during the freeze. For an extended freeze, pause the consumers in Cloudflare to preserve their retry budget.

   Telegram retries webhook responses outside 2xx. It retains pending updates for at most 24 hours and does not publish an exact webhook retry schedule. Keep the freeze short and preserve pending updates when switching the webhook. [Telegram Bot API](https://core.telegram.org/bots/api#getting-updates)

3. Export final D1, OAuth KV and Vectorize snapshots. Keep the dumps private. Use a fresh state directory for the import and an empty Qdrant collection.

       node dist/native.mjs import DUMP.sql
       node dist/native.mjs import-kv OAUTH.json
       node dist/native.mjs import-vectors VECTORS.ndjson

   The D1 command also accepts a SQLite file. It checks row counts, integrity and foreign keys before publishing and refuses to replace an existing target. The OAuth import preserves key expiry and skips expired keys. The vector import streams NDJSON, checks the exact count, and compares a sample of values after cosine normalization. If a failed vector import left points in the collection, use a fresh collection and rerun the import.

4. Copy changed objects after the freeze. Use checksums since multipart ETags can differ across gateways. Compare the inventories and review deletions from the source since the first copy.

       rclone copy r2:SOURCE_BUCKET s3:TARGET_BUCKET --metadata --checksum
       rclone lsjson r2:SOURCE_BUCKET --recursive --files-only > r2-inventory.json
       node dist/native.mjs check-objects "$STATE_DIR/memesave.sqlite" r2-inventory.json private-object-report.json

   The object check lists S3 once, compares sizes with the source inventory and database, and reads only the keys with a database SHA-256 to compare the hash. Keep the source inventory private. Missing `tmp/` objects are expected. Extra objects are reported for review. The optional JSON report contains object names and is private. Resolve missing permanent keys and size or hash mismatches before switching.

5. Start native with `READ_ONLY=1`. Check the health endpoint, the web app, an authenticated library read and a signed media download via the proposed nginx route. Check the Qdrant collection name and source counts. Freeze stays on at the old Worker.
6. Switch DNS and nginx routing. Confirm the Telegram webhook points to `/webhook` with the original secret and preserve pending updates. Confirm BTCPay targets `/pay/btcpay` and uses the existing webhook secret. Keep or update the OpenRouter batch callback at `/batch/webhook`. If the origin changes, update BotFather's Mini App URL and Telegram login redirect `/auth/telegram/callback`, OpenRouter's redirect `/oauth/callback`, MCP client endpoints, and tiktok-sync's API base. Update CI and service environment variables for the chosen origin, storage destinations and new secrets.
7. Clear native `READ_ONLY` and restart. Confirm pending Telegram updates arrive, queued jobs complete, and webhook retries from BTCPay and OpenRouter settle. Poll any already submitted OpenRouter batches using the original API credentials. Keep a record of the cutover time and keep the Worker frozen.

## Rollback

Before native accepts writes, restore routing and the three webhook destinations to the Worker. Clear its `READ_ONLY` flag and resume its consumers. Stop the native service.

After native accepts writes, freeze both sides while preserving the native state files, S3 and Qdrant. Reconcile native writes, pending jobs and payment events with D1, R2, KV and Vectorize before allowing the Worker to write again. Preserve Telegram pending updates during either change. An immediate switch to the old snapshot would lose post-cutover changes.

## Local verification

    npm run typecheck
    npm test -- --maxWorkers 6
    npm run test:native
    npm run build:native
    sh scripts/build-helpers.sh
    sh scripts/package-native.sh
    node native/test/e2e.mjs

For the end-to-end test, use disposable loopback Qdrant and S3 instances, an empty S3 bucket, and the S3 and Qdrant settings above. `E2E_D1` and `E2E_KV` optionally seed the test from exports. The test creates a temporary state directory and uses fake Telegram and OpenRouter responses. It writes synthetic objects and vectors to the disposable services.
