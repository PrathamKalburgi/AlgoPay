import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Pool } = pg;

export type PgPool = pg.Pool;

export function createPgPool(databaseUrl: string): PgPool {
  const isSupabase = /\.supabase\.(co|com)\b/i.test(databaseUrl);
  const needsSsl =
    isSupabase || /[?&]sslmode=(require|verify-full|verify-ca)\b/i.test(databaseUrl);
  return new Pool({
    connectionString: databaseUrl,
    ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    // Keep pool compact for Supabase Free Session Pooler (default pool_size=15).
    max: isSupabase ? 5 : 15,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
}

export async function runMigrations(
  pool: Pick<PgPool, "query">,
  migrationsDir?: string,
): Promise<string[]> {
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = migrationsDir ?? join(here, "migrations");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));
  for (const file of files) {
    const sql = readFileSync(join(dir, file), "utf8");
    await pool.query(sql);
  }
  return files;
}
