import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import r2IncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache";
import { withRegionalCache } from "@opennextjs/cloudflare/overrides/incremental-cache/regional-cache";
import doShardedTagCache from "@opennextjs/cloudflare/overrides/tag-cache/do-sharded-tag-cache";
import doQueue from "@opennextjs/cloudflare/overrides/queue/do-queue";

// Full caching stack for ISR + on-demand revalidation (revalidatePath on CMS saves):
// - R2 incremental cache (with regional Cache API layer for faster reads)
// - Durable Object queue for time-based revalidation (revalidate = 60 pages)
// - Durable Object sharded tag cache for revalidatePath/revalidateTag
// No cachePurge: that requires a Cloudflare zone (custom domain); workers.dev
// has no zone. Tag cache still updates correctly without it.
export default defineCloudflareConfig({
  incrementalCache: withRegionalCache(r2IncrementalCache, { mode: "short-lived" }),
  queue: doQueue,
  tagCache: doShardedTagCache({ baseShardSize: 12 }),
  enableCacheInterception: true,
});
