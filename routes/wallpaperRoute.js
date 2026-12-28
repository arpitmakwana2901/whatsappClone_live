const express = require("express");
const auth = require("../middleware/auth");
const upload = require("../utils/uploadMiddleware");
const {
  getAllWallpapers,
  getChatWallpaper,
  setChatWallpaper,
  resetChatWallpaper,
  setGlobalWallpaper,
  resetGlobalWallpaper,
  uploadWallpaperImage,
} = require("../controllers/wallpaperController");

const wallpaperRoute = express.Router();

// List global + all shared per-chat wallpapers for authenticated user
wallpaperRoute.get("/", auth, getAllWallpapers);

// Upload a custom wallpaper image file
wallpaperRoute.post("/upload", auth, upload.single("file"), uploadWallpaperImage);

// Update / reset authenticated user's global default wallpaper
wallpaperRoute.put("/global", auth, setGlobalWallpaper);
wallpaperRoute.delete("/global", auth, resetGlobalWallpaper);

// Fetch, set, or reset shared wallpaper for a specific direct contact or group chat
wallpaperRoute.get("/:chatId", auth, getChatWallpaper);
wallpaperRoute.put("/:chatId", auth, setChatWallpaper);
wallpaperRoute.delete("/:chatId", auth, resetChatWallpaper);

module.exports = wallpaperRoute;
