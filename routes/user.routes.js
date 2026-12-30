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
router.get(
  "/",
  authenticateToken,
  authorizeRoles("admin"),
  userController.getUsers
);

// Owner or admin: retrieve a specific user
router.get(
  "/:id",
  authenticateToken,
  authorizeSelfOrAdmin,
  userController.getUser
);

// Public registration: existing validation remains
router.post(
  "/",
  validateCreateUser,
  validateRequest,
  userController.createUser
);

module.exports = router;