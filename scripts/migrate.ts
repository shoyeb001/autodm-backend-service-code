import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import dns from 'dns';
import postgres from 'postgres';

// 1. Ensure reliable DNS resolution using public DNS (Google & Cloudflare)
dns.setServers(['8.8.8.8', '1.1.1.1']);

const originalLookup = dns.lookup;
dns.lookup = function (hostname: string, options: any, callback: any) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  dns.resolve4(hostname, (err, addresses) => {
    if (err) {
      return originalLookup(hostname, options, callback);
    }
    if (options && options.all) {
      return callback(
        null,
        addresses.map((a) => ({ address: a, family: 4 }))
      );
    }
    return callback(null, addresses[0], 4);
  });
};

async function run() {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error('DATABASE_URL is not defined in .env');

  console.log('⚡ Connecting to Neon PostgreSQL...');
  const sql = postgres(dbUrl, { ssl: 'require', max: 1 });

  try {
    const [info] = await sql`SELECT current_database(), current_user, version();`;
    console.log(`✅ Connected to database "${info.current_database}" as user "${info.current_user}"`);

    const drizzleDir = path.resolve('drizzle');
    const migrationFiles = fs
      .readdirSync(drizzleDir)
      .filter((file) => file.endsWith('.sql'))
      .sort();

    if (migrationFiles.length === 0) {
      throw new Error(`No SQL migration files found in: ${drizzleDir}`);
    }

    for (const fileName of migrationFiles) {
      const migrationFile = path.join(drizzleDir, fileName);
      const content = fs.readFileSync(migrationFile, 'utf8');
      const statements = content.split('--> statement-breakpoint');

      console.log(`🚀 Applying ${fileName} (${statements.length} statements)...`);

      for (let i = 0; i < statements.length; i++) {
        const stmt = statements[i].trim();
        if (!stmt) continue;

        try {
          await sql.unsafe(stmt);
          console.log(`  ✓ [${i + 1}/${statements.length}] Applied statement`);
        } catch (err: any) {
          if (
            err.message?.includes('already exists') ||
            err.code === '42710' || // duplicate object
            err.code === '42P07'    // table already exists
          ) {
            console.log(`  - [${i + 1}/${statements.length}] Skipped (already exists)`);
          } else {
            console.error(`  ✗ [${i + 1}/${statements.length}] Error:`, err.message);
            throw err;
          }
        }
      }
    }

    console.log('\n🎉 ALL DATABASE SCHEMAS MIGRATED SUCCESSFULLY!');
  } finally {
    await sql.end();
  }
}

run().catch((err) => {
  console.error('\n❌ Migration failed:', err.message || err);
  process.exit(1);
});
