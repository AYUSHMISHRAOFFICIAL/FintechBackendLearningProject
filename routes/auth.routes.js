const express = require("express");
const router = express.Router();

const authController = require("../controllers/auth.controller");

const { validateLogin } = require("../validators/auth.validator");

const validateRequest = require("../middleware/validation.middleware");

const { loginLimiter } = require("../middleware/rateLimiter");

router.post(
  "/login",
  loginLimiter,
  validateLogin,
  validateRequest,
  authController.login
);

module.exports = router;
