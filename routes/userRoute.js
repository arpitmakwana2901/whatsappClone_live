const express = require("express");
const auth = require("../middleware/auth");
const upload = require("../utils/uploadMiddleware");
const {
  getAllUsers,
  getUserStatus,
  updateProfile,
  registerPushToken,
  removePushToken,
} = require("../controllers/userController");
const { register, login } = require("../controllers/authController");

const userRoute = express.Router();

// Get list of registered contacts (Protected with JWT auth)
userRoute.get("/", auth, getAllUsers);

const avatarUpload = upload.fields([
  { name: "avatar", maxCount: 1 },
  { name: "file", maxCount: 1 },
  { name: "image", maxCount: 1 },
  { name: "photo", maxCount: 1 },
]);

// Update current authenticated user's profile & privacy settings
userRoute.patch("/profile", auth, avatarUpload, updateProfile);
userRoute.put("/profile", auth, avatarUpload, updateProfile);
userRoute.post("/avatar", auth, avatarUpload, updateProfile);
userRoute.patch("/avatar", auth, avatarUpload, updateProfile);

// Register or remove Expo push notification tokens
userRoute.post("/push-token", auth, registerPushToken);
userRoute.delete("/push-token", auth, removePushToken);

// Get single user online / last seen status (Protected with JWT auth)
userRoute.get("/:id/status", auth, getUserStatus);
userRoute.get("/status/:id", auth, getUserStatus);

// Backward compatibility redirects/aliases
userRoute.post("/registration", register);
userRoute.post("/login", login);

module.exports = userRoute;
