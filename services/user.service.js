const userRepository = require("../repositories/user.repository");
const bcrypt = require("bcrypt");

async function getAllUsers() {
  return userRepository.findAll();
}

async function getUserById(id) {
  const userId = Number(id);

  if (!Number.isInteger(userId) || userId <= 0) {
    const error = new Error("Invalid user ID");
    error.statusCode = 400;
    throw error;
  }

  const user = await userRepository.findById(userId);

  if (!user) {
    const error = new Error("User not found");
    error.statusCode = 404;
    throw error;
  }

  return user;
}

async function createUser(email, password) {
  const passwordHash = await bcrypt.hash(password, 12);

  return userRepository.create(email, passwordHash);
}

module.exports = {
  getAllUsers,
  getUserById,
  createUser
};