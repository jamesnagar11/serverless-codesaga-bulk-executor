import 'dotenv/config';
import { createClient } from 'redis';

export const subscriber = createClient({
    url: process.env.REDIS_URL!,
    socket: {
        reconnectStrategy: retries => {
            if (retries > 5) return new Error('Too many retries');
            return Math.min(retries * 50, 500);
        }
    }
});

subscriber.on('error', (err) => {
    console.error('Redis Subscriber Error : ', err);
});

subscriber.on('connect', () => console.log('Redis Subscriber connected'));