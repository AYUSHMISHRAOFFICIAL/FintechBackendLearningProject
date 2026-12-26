const express = require("express");

const router = express.Router();

const userController = require("../controllers/user.controller");

const {
  validateCreateUser
} = require("../validators/user.validator");

const validateRequest = require("../middleware/validation.middleware");

router.get("/", userController.getUsers);

router.get("/:id", userController.getUser);

router.post(
  "/",
  validateCreateUser,
  validateRequest,
  userController.createUser
);

module.exports = router;