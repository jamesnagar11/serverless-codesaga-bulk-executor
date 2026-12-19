# CodeSaga bulk executor

This Bun worker batches Redis stream entries for the [processor](src/processor.ts). The [worker loop](src/index.ts) tracks message IDs separately so it can acknowledge the entries after processing.

## Why a small batch can wait

The worker uses a 20-second window. When the timer expires it takes up to 100 queued jobs and passes their payloads to the processor. Once processing returns, it acknowledges those IDs with `XACK` and removes them with `XDEL`. The window is a scheduling interval, not a latency guarantee.

## Check a deployment

Build with `bun install --frozen-lockfile` and `bun run build`. Review [Redis settings](src/config/redis.ts) and [Prisma configuration](prisma.config.ts) before starting with `bun run start`.

- Check `GET /health` on the configured `PORT` for HTTP liveness.
- Compare `BULK_STREAM_KEY` and `BULK_CONSUMER_GROUP` with the deployed stream and group.
- In a configured Redis CLI, inspect `XINFO GROUPS <stream>` and `XPENDING <stream> <group>`. If pending counts persist across several windows, check processor logs and database connectivity before retrying any writes.
