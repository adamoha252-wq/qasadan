import { PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'

/**
 * Prisma client with a PostgreSQL driver adapter.
 *
 * Why an adapter: on Cloudflare Workers the classic Prisma query engine
 * (Rust binary/WASM) is not supported — the driver-adapter + client-engine
 * path is the officially supported one there. On Vercel/Node it works
 * identically, so this single code path serves both hosts.
 *
 * Workers specifics (see prisma/orm#28012): the pg adapter's connection
 * pool must not outlive the request that created it, or promises created
 * by that request can never settle ("worker code hung"). So on Workers we
 * create a fresh client per request and disconnect it via ctx.waitUntil
 * after the response is sent. On Node (Vercel) we keep the classic
 * process-wide singleton.
 */

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
}

/** True when running inside the Cloudflare Workers runtime. */
function isWorkers(): boolean {
  return typeof (globalThis as Record<string, unknown>).WebSocketPair !== 'undefined'
}

function createClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    // Fail loudly and early — a missing URL would otherwise surface as
    // cryptic adapter errors deep inside the first query.
    throw new Error('DATABASE_URL is not set')
  }
  // Supabase pooler (PgBouncer, transaction mode) does not support prepared
  // statements — the pg driver must run them inline.
  const isPooler = /pooler\.supabase\.com/.test(connectionString)
  const adapter = new PrismaPg({
    connectionString,
    pool: { max: 3 },
    ...(isPooler ? { pgOptions: { prepare: false } } : {}),
  })
  return new PrismaClient({
    adapter,
    log: ['warn', 'error'],
  })
}

// ---- Node / Vercel path: classic process-wide singleton --------------------
if (!isWorkers() && !globalForPrisma.prisma) {
  globalForPrisma.prisma = createClient()
}

// ---- Workers path: per-request client in AsyncLocalStorage ----------------
type ALS = import('node:async_hooks').AsyncLocalStorage<PrismaClient>
const globalForALS = globalThis as unknown as { __qasadanPrismaALS?: ALS }
if (isWorkers() && !globalForALS.__qasadanPrismaALS) {
  // workerd provides node:async_hooks via nodejs_compat
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  globalForALS.__qasadanPrismaALS = new (require('node:async_hooks').AsyncLocalStorage)()
}

/**
 * Lazily create the per-request client inside the current ALS scope and
 * register its disconnect with ctx.waitUntil (runs after the response).
 *
 * Note: without an enclosing `als.run(...)` scope (i.e. before the adapter
 * opens one) each call gets a throwaway client — acceptable during build
 * prerender, never on the request path in practice.
 */
function workersClientInScope(): PrismaClient {
  const als = globalForALS.__qasadanPrismaALS!
  const existing = als.getStore()
  if (existing) return existing

  const client = createClient()
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getCloudflareContext } = require('@opennextjs/cloudflare')
    const { ctx } = getCloudflareContext()
    // waitUntil keeps the isolate alive after the response until the pool
    // is fully drained — the recommended pattern for DB clients on Workers.
    ctx.waitUntil(
      client.$disconnect().catch((err: unknown) => {
        console.error('prisma disconnect failed:', err)
      })
    )
  } catch (err) {
    console.warn('prisma: could not register waitUntil disconnect:', err)
  }

  // Re-enter through ALS.run so every later access in this async context
  // (and anything it awaits) shares this exact client.
  let scoped: PrismaClient = client
  try {
    scoped = als.run(client, () => client)
  } catch {
    scoped = client
  }
  return scoped
}

/**
 * The app's Prisma client.
 * - Node/Vercel: process-wide singleton (classic Prisma pattern).
 * - Workers: resolves per-request, scoped by AsyncLocalStorage, disconnect
 *   scheduled via ctx.waitUntil. Accessed as normal (`db.model.findMany()`)
 *   — the proxy opens the request scope on first member access.
 */
export const db: PrismaClient = new Proxy({} as PrismaClient, {
  apply() {
    throw new Error('db is not callable')
  },
  get(_target, prop) {
    if (!isWorkers()) {
      const singleton = globalForPrisma.prisma!
      const value = Reflect.get(singleton, prop)
      return typeof value === 'function' ? value.bind(singleton) : value
    }
    // Workers: ensure a client for the current async context, then delegate.
    const client = workersClientInScope()
    const value = Reflect.get(client, prop)
    return typeof value === 'function' ? value.bind(client) : value
  },
})
