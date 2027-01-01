const express = require("express");
const router = express.Router();

const userController = require("../controllers/user.controller");

const { authenticateToken } = require("../middleware/auth.middleware");

const {
  authorizeRoles,
  authorizeSelfOrAdmin
} = require("../middleware/authorization.middleware");

const { validateCreateUser } = require("../validators/user.validator");
const validateRequest = require("../middleware/validation.middleware");

// Admin-only: retrieve all users
/**
 * @swagger
 * /api/v1/users:
 *   get:
 *     summary: Retrieve all users
 *     description: Admin-only endpoint to retrieve all registered users.
 *     tags:
 *       - Users
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Users retrieved successfully
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Admin access required
 */
router.get(
  "/",
  authenticateToken,
  authorizeRoles("admin"),
  userController.getUsers
);

// Owner or admin: retrieve a specific user
/**
 * @swagger
 * /api/v1/users/{id}:
 *   get:
 *     summary: Retrieve a user by ID
 *     description: Allows a user to retrieve their own profile or an admin to retrieve any profile.
 *     tags:
 *       - Users
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: User ID
 *     responses:
 *       200:
 *         description: User retrieved successfully
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Access denied
 *       404:
 *         description: User not found
 */
router.get(
  "/:id",
  authenticateToken,
  authorizeSelfOrAdmin,
  userController.getUser
);

// Public registration: existing validation remains
/**
 * @swagger
 * /api/v1/users:
 *   post:
 *     summary: Register a new user
 *     description: Creates a customer account using email and password.
 *     tags:
 *       - Users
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
 *                 example: newuser@example.com
 *               password:
 *                 type: string
 *                 format: password
 *                 minLength: 8
 *     responses:
 *       201:
 *         description: User created successfully
 *       400:
 *         description: Invalid registration details
 */
router.post(
  "/",
  validateCreateUser,
  validateRequest,
  userController.createUser
);

module.exports = router;