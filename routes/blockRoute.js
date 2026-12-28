const express = require("express");
const auth = require("../middleware/auth");
const {
  blockUser,
  unblockUser,
  getBlockedUsers,
  getBlockStatus,
} = require("../controllers/blockController");

const blockRoute = express.Router();

// GET /api/blocks - List all contacts blocked by authenticated user
blockRoute.get("/", auth, getBlockedUsers);

// GET /api/blocks/:userId/status - Check block status with a specific user
blockRoute.get("/:userId/status", auth, getBlockStatus);

// POST /api/blocks/:userId - Block a contact
blockRoute.post("/:userId", auth, blockUser);

// DELETE /api/blocks/:userId - Unblock a contact
blockRoute.delete("/:userId", auth, unblockUser);

module.exports = blockRoute;
