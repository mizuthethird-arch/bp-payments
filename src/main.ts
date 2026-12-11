import { createBroker, createLogger, createPool, listenForShutdown, loadConfig } from '@barpraza/service-kit';
import { buildApp } from './app.js';

const config = loadConfig();
const logger = createLogger(config.LOG_LEVEL);
const pool = createPool(config);
const broker = createBroker(config.RABBITMQ_URL);

const server = buildApp(config.SERVICE_NAME, pool, logger, broker).listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'listening');
});
listenForShutdown({ server, pool, logger, consumers: [{ stop: () => broker.close() }] });
