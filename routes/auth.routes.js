const express = require("express");
const router = express.Router();

const authController = require("../controllers/auth.controller");

const { validateLogin } = require("../validators/auth.validator");

const validateRequest = require("../middleware/validation.middleware");

const { loginLimiter } = require("../middleware/rateLimiter");

/**
 * @swagger
 * /api/v1/auth/login:
 *   post:
 *     summary: Authenticate a FinPay user
 *     description: Validates user credentials and returns a JWT access token.
 *     tags:
 *       - Authentication
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: user@example.com
 *               password:
 *                 type: string
 *                 format: password
 *                 example: YourPassword123
 *     responses:
 *       200:
 *         description: Login successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Login successful
 *                 data:
 *                   type: object
 *                   properties:
 *                     accessToken:
 *                       type: string
 *                       description: JWT access token
 *                     tokenType:
 *                       type: string
 *                       example: Bearer
 *                     expiresIn:
 *                       type: integer
 *                       example: 3600
 *                     user:
 *                       type: object
 *                       properties:
 *                         id:
 *                           type: integer
 *                         email:
 *                           type: string
 *                           format: email
 *                         role:
 *                           type: string
 *       400:
 *         description: Invalid request body
 *       401:
 *         description: Invalid email or password
 *       429:
 *         description: Too many login attempts
 *       500:
 *         description: Internal server error
 */
router.post(
  "/login",
  loginLimiter,
  validateLogin,
  validateRequest,
  authController.login
);

module.exports = router;
