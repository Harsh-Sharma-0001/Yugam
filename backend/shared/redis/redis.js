import Redis from "ioredis";

let redisUrl = process.env.REDIS_URL || "redis://localhost:6379";

// Strip empty auth credentials (e.g. redis://:@redis:6379) when REDIS_PASSWORD is unset
if (redisUrl.includes(":@") && !process.env.REDIS_PASSWORD) {
    redisUrl = redisUrl.replace("://@", "://").replace(":@", "");
}

const redisOptions = {};
if (process.env.REDIS_PASSWORD && !redisUrl.includes("@")) {
    redisOptions.password = process.env.REDIS_PASSWORD;
}

const redis = new Redis(redisUrl, redisOptions);

redis.on("connect", () => {
    console.log("Redis connected");
});

redis.on("error", (err) => {
    console.warn("Redis connection warning:", err.message);
});

export default redis;
