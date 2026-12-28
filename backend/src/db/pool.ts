import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Pool } = pg;

export type PgPool = pg.Pool;

const MIGRATION_ADVISORY_LOCK_ID = 782200127;

export function createPgPool(databaseUrl: string, opts: { max?: number } = {}): PgPool {
  const isSupabase = /\.supabase\.(co|com)\b/i.test(databaseUrl);
  const explicitVerify = /[?&]sslmode=(verify-full|verify-ca)\b/i.test(databaseUrl);
  const needsSsl =
    isSupabase || /[?&]sslmode=(require|verify-full|verify-ca)\b/i.test(databaseUrl);
  return new Pool({
    connectionString: databaseUrl,
    ...(needsSsl ? { ssl: { rejectUnauthorized: explicitVerify } } : {}),
    // Keep pool compact for Supabase Free Session Pooler (default pool_size=15).
    max: opts.max ?? (isSupabase ? 5 : 15),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
}

export async function runMigrations(
  pool: Pick<PgPool, "query"> & { connect?: () => Promise<pg.PoolClient> },
  migrationsDir?: string,
): Promise<string[]> {
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = migrationsDir ?? join(here, "migrations");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  const exec = async (q: Pick<PgPool, "query">): Promise<string[]> => {
    await q.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
    );
    const appliedRes = await q.query<{ filename: string }>(
      "SELECT filename FROM schema_migrations",
    );
    const applied = new Set((appliedRes.rows ?? []).map((r) => r.filename));
    const newlyApplied: string[] = [];
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = readFileSync(join(dir, file), "utf8");
      await q.query("BEGIN");
      try {
        await q.query(sql);
        await q.query("INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING", [
          file,
        ]);
        await q.query("COMMIT");
        newlyApplied.push(file);
      } catch (err) {
        await q.query("ROLLBACK").catch(() => {});
        throw err;
      }
    }
    return newlyApplied;
  };

  if (typeof pool.connect === "function") {
    const client = await pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_ADVISORY_LOCK_ID]);
      return await exec(client);
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_ADVISORY_LOCK_ID]).catch(() => {});
      client.release();
    }
  }

  return exec(pool);
}
