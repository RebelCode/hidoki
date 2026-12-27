import { BRAND } from './brand.ts';
import { legacyEnvWarning, loadConfig, readEnv } from './config.ts';
import { startServer } from './server.ts';

const envWarning = legacyEnvWarning(readEnv().legacy);
if (envWarning) console.warn(envWarning);
const config = loadConfig();
const running = await startServer(config);
console.log(`${BRAND.name} listening on port ${running.port} (data: ${config.dataDir})`);

const shutdown = async () => {
  await running.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
