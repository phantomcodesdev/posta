import 'dotenv/config';
import { defineConfig } from 'prisma/config';

function isConfiguredDatabaseUrl(url: string | undefined): url is string {
  if (!url) {
    return false;
  }
  const trimmed = url.trim();
  if (!trimmed) {
    return false;
  }
  return !/USER:PASSWORD@HOST|HOST(?:-pooler)?\.REGION\.aws\.neon\.tech/i.test(trimmed);
}

// Prefer Neon's direct (non-pooled) connection URL for Prisma CLI migrations when configured
// with a real value, falling back cleanly to DATABASE_URL when DIRECT_DATABASE_URL is unset
// or still left as the example placeholder.
const datasourceUrl = isConfiguredDatabaseUrl(process.env['DIRECT_DATABASE_URL'])
  ? process.env['DIRECT_DATABASE_URL']
  : process.env['DATABASE_URL'];

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    ...(datasourceUrl ? { url: datasourceUrl } : {}),
  },
});
