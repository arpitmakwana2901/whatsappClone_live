const express = require("express");
const auth = require("../middleware/auth");
const {
  createGroup,
  getMyGroups,
  getGroupDetails,
  updateGroupInfo,
  addGroupMembers,
  removeGroupMember,
  toggleGroupAdmin,
  getGroupMessages,
} = require("../controllers/groupController");

const groupRoute = express.Router();

// POST /groups - Create a new group
groupRoute.post("/", auth, createGroup);

// GET /groups - List all groups for the authenticated user
groupRoute.get("/", auth, getMyGroups);

// GET /groups/:groupId - Get group metadata & members
groupRoute.get("/:groupId", auth, getGroupDetails);

// PATCH /groups/:groupId - Update group name, description, avatar, or settings
groupRoute.patch("/:groupId", auth, updateGroupInfo);

// POST /groups/:groupId/members - Add members to group (admin only)
groupRoute.post("/:groupId/members", auth, addGroupMembers);

// DELETE /groups/:groupId/members/:memberId - Remove member or leave group
groupRoute.delete("/:groupId/members/:memberId", auth, removeGroupMember);

// PATCH /groups/:groupId/admins/:memberId - Promote/demote admin
groupRoute.patch("/:groupId/admins/:memberId", auth, toggleGroupAdmin);

// GET /groups/:groupId/messages - Fetch group chat history
groupRoute.get("/:groupId/messages", auth, getGroupMessages);

module.exports = groupRoute;
