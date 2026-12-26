require("dotenv").config();

const crypto = require("crypto");

const secret = process.env.JWT_SECRET;

if (!secret) {
    throw new Error("JWT_SECRET is not configured");
}

const header = {
    alg: "HS256",
    typ: "JWT"
};

const payload = {
    id: 1,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600
};

const encode = obj =>
    Buffer.from(JSON.stringify(obj)).toString("base64url");

const unsigned = `${encode(header)}.${encode(payload)}`;

const signature = crypto
    .createHmac("sha256", secret)
    .update(unsigned)
    .digest("base64url");

console.log(`${unsigned}.${signature}`);
