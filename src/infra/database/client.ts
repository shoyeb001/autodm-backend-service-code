import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema.js';

let dbInstance: ReturnType<typeof drizzle<typeof schema>> | null = null;

export function getDb() {
  if (!dbInstance) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error('DATABASE_URL environment variable is not defined');
    }
    // For Supabase Transaction Pooler (port 6543), prepare: false is required
    const client = postgres(connectionString, {
      max: 1, // Keep 1 connection per Lambda instance
      prepare: false,
      ssl: 'require',
    });
    dbInstance = drizzle({ client, schema });
  }
  return dbInstance;
}

export { schema };
