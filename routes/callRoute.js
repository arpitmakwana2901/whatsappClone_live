const express = require("express");
const auth = require("../middleware/auth");
const {
  getCallHistory,
  issueCallToken,
  startCall,
  declineCall,
} = require("../controllers/callController");

const callRoute = express.Router();

// GET /calls - Fetch authenticated user's call history
callRoute.get("/", auth, getCallHistory);

// POST /calls/initiate - Initiate a voice or video call (REST fallback)
callRoute.post("/initiate", auth, startCall);

// POST /calls/token - Get/refresh LiveKit room token for an active call
callRoute.post("/token", auth, issueCallToken);

// POST /calls/reject - Decline an incoming call (REST fallback for notification actions)
callRoute.post("/reject", auth, declineCall);

module.exports = callRoute;
