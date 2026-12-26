const { createRedisConnection } = require("./redis");

const redis = createRedisConnection();

module.exports = redis;
