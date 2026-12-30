const crypto = require("crypto");

function base64UrlToBuffer(str) {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/")
    + "=".repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

function verifyJwtHs256(token, secret) {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid token format");
  }

  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const header = JSON.parse(base64UrlToBuffer(encodedHeader).toString("utf8"));

  if (header.alg !== "HS256") {
    throw new Error("Unsupported token algorithm");
  }

  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(`${encodedHeader}.${encodedPayload}`)
    .digest();

  const actualSignature = base64UrlToBuffer(encodedSignature);

  if (
    actualSignature.length !== expectedSignature.length ||
    !crypto.timingSafeEqual(actualSignature, expectedSignature)
  ) {
    throw new Error("Invalid token signature");
  }

  const payload = JSON.parse(base64UrlToBuffer(encodedPayload).toString("utf8"));

  if (
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp)
  ) {
    throw new Error("Invalid token expiry");
  }

  if (Date.now() >= payload.exp * 1000) {
    throw new Error("Token expired");
  }

  return payload;
}

function authenticateToken(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      success: false,
      message: "Access token required"
    });
  }

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    return res.status(500).json({
      success: false,
      message: "Authentication secret is not configured"
    });
  }

  const token = authHeader.slice(7).trim();

  try {
    const payload = verifyJwtHs256(token, secret);
    const rawUserId = payload.id ?? payload.userId ?? payload.sub;
    const userId = Number(rawUserId);

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(401).json({
        success: false,
        message: "Invalid token payload"
      });
    }

    req.user = { ...payload, id: userId };
    return next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: error.message === "Token expired"
        ? "Token expired"
        : "Invalid or expired token"
    });
  }
}

module.exports = { authenticateToken };
