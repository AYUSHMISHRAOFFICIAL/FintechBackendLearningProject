const pool = require("../config/db");

async function findAll() {
    const result = await pool.query(
        "SELECT id, email, role, created_at FROM users ORDER BY id"
    );

    return result.rows;
}

async function findById(id) {
    const result = await pool.query(
        "SELECT id, email, role, created_at FROM users WHERE id = $1",
        [id]
    );

    return result.rows[0] || null;
}

async function findByEmail(email) {
    const result = await pool.query(
        `SELECT id, email, role, password_hash
         FROM users
         WHERE email = $1`,
        [email]
    );

    return result.rows[0] || null;
}

async function create(email, passwordHash) {
    const result = await pool.query(
        `INSERT INTO users (email, password_hash)
         VALUES ($1, $2)
         RETURNING id, email, role, created_at`,
        [email, passwordHash]
    );

    return result.rows[0];
}

module.exports = {
    findAll,
    findById,
    create,
    findByEmail
};  