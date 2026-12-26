import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Pool } = pg;

export type PgPool = pg.Pool;

export function createPgPool(databaseUrl: string): PgPool {
  return new Pool({
    connectionString: databaseUrl,
    max: 15,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export async function runMigrations(pool: PgPool): Promise<void> {
  const here = dirname(fileURLToPath(import.meta.url));
  const sqlPath = join(here, "migrations", "001_init.sql");
  const sql = readFileSync(sqlPath, "utf8");
  await pool.query(sql);
}
