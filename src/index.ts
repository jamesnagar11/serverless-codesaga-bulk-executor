import { subscriber } from "./config/redis";
import type { MessageType } from "./lib/types";
import { processor } from "./processor";
import { initGroup } from "./utils/init";

interface JobType {
    id: string;
    message: MessageType;
}

const consumer_id = Bun.randomUUIDv7();

async function startWorker() {
    try {
        await subscriber.connect();
        setInterval(() => { subscriber.ping().catch(console.error) }, 60000);
        
        await initGroup(subscriber, process.env.BULK_STREAM_KEY!, process.env.BULK_CONSUMER_GROUP!);
        
        const jobs: JobType[] = [];
        let startTime = Date.now();

        while(true) {
            const elapsed = Date.now() - startTime;
            const remaining = 20000 - elapsed;

            if (remaining <= 0) {
                if (jobs.length > 0) {
                    const batch = jobs.splice(0, 100);
                    const batchToExecute = batch.map((job: JobType) => job.message);
                    const batchJobIds = batch.map((job: JobType) => job.id);
                    await processor(batchToExecute);
                    await subscriber.xAck(
                        process.env.BULK_STREAM_KEY!,
                        process.env.BULK_CONSUMER_GROUP!,
                        batchJobIds
                    );
                    await subscriber.xDel(
                        process.env.BULK_STREAM_KEY!,
                        batchJobIds
                    );
                }
                startTime = Date.now();
                continue;
            }

            const blockTime = Math.max(1, Math.min(remaining, 5000));
            const response = await subscriber.xReadGroup(
                process.env.BULK_CONSUMER_GROUP!,
                `bulk-executor-${consumer_id}`,
                {
                    key: process.env.BULK_STREAM_KEY!,
                    id: '>'
                },
                {
                    COUNT: 100,
                    BLOCK: blockTime
                }
            );

            if(response && response.length > 0 ) {
                for(const res of response) {
                    const messages = res.messages;
                    for(const message of messages) {
                        const payload = message.message as MessageType;
                        jobs.push({id: message.id, message: payload});
                    }
                }
            }

            if (jobs.length >= 100) {
                const batch = jobs.splice(0, 100);
                const batchToExecute = batch.map((job: JobType) => job.message);
                const batchJobIds = batch.map((job: JobType) => job.id);
                await processor(batchToExecute);
                await subscriber.xAck(
                    process.env.BULK_STREAM_KEY!,
                    process.env.BULK_CONSUMER_GROUP!,
                    batchJobIds
                );
                await subscriber.xDel(
                    process.env.BULK_STREAM_KEY!,
                    batchJobIds
                );
                startTime = Date.now();
            }
        }
    } catch (error) {
        await subscriber.xGroupDelConsumer(
            process.env.BULK_STREAM_KEY!,
            process.env.BULK_CONSUMER_GROUP!,
            `bulk-executor-${consumer_id}`
        );
        console.log(`Worker failed to start : ${error}`);
    }
}

startWorker();