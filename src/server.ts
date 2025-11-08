import Fastify from 'fastify';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import websocketPlugin from '@fastify/websocket';
import Redis from 'ioredis';
import dotenv from 'dotenv';
dotenv.config();

const server = Fastify({ logger: true });
server.register(websocketPlugin);

const orderQueue = new Queue('orderqueue', {
    connection: {
        host: 'localhost',
        port: 6379
    }
});

const redisSubscriber = new Redis({ host: 'localhost', port: 6379 });
const activeConnections: Map<string, any> = new Map();


server.get('/', async (request, reply) => {
  return { status : 200, message: 'Server is running!' };
});

server.register(async function (fastify) {
    fastify.post('/api/order/execute', { websocket: true }, (connection, req) => {
        const orderId = randomUUID();
        const orderData = req.body as Record<string, unknown>;

        activeConnections.set(orderId, connection);
        server.log.info(`[${orderId}] WebSocket connection established.`);
        // Clean up when connection closes
        connection.on('close', () => {
            activeConnections.delete(orderId);
            server.log.info(`[${orderId}] WebSocket connection closed.`);
        });
        
        connection.send(JSON.stringify({ orderId, status: 'pending' }));

        orderQueue.add('market-order', { orderId, ...orderData });
        server.log.info(`[${orderId}] Order added to the queue.`);
    });
});

// This listens for messages published by the worker.
redisSubscriber.subscribe('order-updates', (err: string | null) => {
    if (err) {
        server.log.error('Failed to subscribe to Redis channel: ' + err);
    } else {
        server.log.info('Subscribed to order-updates channel.');
    }
});

// This is the message handler. It triggers every time the worker publishes an update.
redisSubscriber.on('message', (channel:string, message:string) => {
    try {
        server.log.info({ channel, message }, `Received message from Redis`);
        const update = JSON.parse(message);
        const { orderId, status, data } = update;

        // Find the correct WebSocket connection for this orderId
        const connection = activeConnections.get(orderId);

        if (connection) {
            // Send the update to the client
            connection.send(JSON.stringify({ orderId, status, data }));
            server.log.info(`[${orderId}] Sent status update to client: ${status}`);

            // If the order is finished, we can close the connection.
            if (status === 'confirmed' || status === 'failed') {
                connection.close();
            }
        }
    } catch (error) {
        server.log.error('Error processing message from Redis: ' + error);
    }
});


const start = async () => {
    try {
        await server.listen({ port: Number(process.env.PORT) || 3000, host: '0.0.0.0' });
    } catch (err) {
        server.log.error(err);
        process.exit(1);
    }
}

start();