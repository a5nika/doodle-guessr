import amqp from 'amqplib';
import config from '../config/index.js';
import logger from '../utils/logger.js';

let connection = null;
let channel = null;

export const connectRabbitMQ = async () => {
  if (!config.rabbitmq.url) return;
  try {
    if (!connection) {
      connection = await amqp.connect(config.rabbitmq.url);
      connection.on('error', (err) => { logger.error('RabbitMQ connection error:', err); connection = null; });
      connection.on('close', () => { logger.warn('RabbitMQ connection closed.'); connection = null; });
      logger.info('RabbitMQ connected successfully.');
    }
    if (!channel) {
      channel = await connection.createChannel();
      channel.on('error', (err) => { logger.error('RabbitMQ channel error:', err); channel = null; });
      channel.on('close', () => { logger.warn('RabbitMQ channel closed.'); channel = null; });
      logger.info('RabbitMQ channel created.');
    }

    await channel.assertExchange(config.rabbitmq.gameEventsExchange, 'topic', { durable: true });
    await channel.assertQueue(config.rabbitmq.queueName, { durable: true });
    await channel.bindQueue(config.rabbitmq.queueName, config.rabbitmq.gameEventsExchange, config.rabbitmq.routingKey);
    logger.info('RabbitMQ setup complete.');
  } catch (error) {
    logger.error('Failed to connect/setup RabbitMQ:', error);
    connection = null;
    channel = null;
  }
};

export const publishAnalyticsEvent = (eventName, payload) => {
  if (!channel) {
    logger.warn(`[RabbitMQ] Channel not available, dropping event: ${eventName}`);
    return;
  }
  try {
    channel.publish(
      config.rabbitmq.gameEventsExchange,
      `analytics.${eventName}`,
      Buffer.from(JSON.stringify({ eventName, payload, timestamp: new Date().toISOString() })),
      { persistent: true, contentType: 'application/json' }
    );
    logger.debug(`[RabbitMQ] Published: ${eventName}`);
  } catch (error) {
    logger.error(`[RabbitMQ] Failed to publish '${eventName}': ${error.message}`);
  }
};

export const closeRabbitMQ = async () => {
  if (!config.rabbitmq.url) return;
  try {
    if (channel) { await channel.close(); channel = null; }
    if (connection) { await connection.close(); connection = null; }
    logger.info('RabbitMQ connection closed.');
  } catch (error) {
    logger.error('Error closing RabbitMQ:', error);
  }
};