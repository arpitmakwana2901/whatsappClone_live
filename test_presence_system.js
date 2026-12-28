// backend/test_presence_system.js
// End-to-end Socket.IO + REST verification for TAVRA Live Presence

process.env.NODE_ENV = "test";
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });
const assert = require("assert");
const { spawn } = require("child_process");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { io: ClientIO } = require("socket.io-client");

const connection = require("./config/db");
const UserModel = require("./model/userModel");
const BlockedUserModel = require("./model/blockedUserModel");

const TEST_PORT = 3698;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await delay(200);
  }
  throw new Error("Timed out waiting for test server");
}

function waitForEvent(socket, event, predicate = () => true, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for "${event}"`));
    }, timeoutMs);

    const handler = (data) => {
      if (predicate(data)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(data);
      }
    };
    socket.on(event, handler);
  });
}

function emitWithAck(socket, event, payload) {
  return new Promise((resolve) => {
    socket.emit(event, payload, (ack) => resolve(ack));
  });
}

async function runPresenceTests() {
  console.log("==========================================================");
  console.log("   TAVRA LIVE PRESENCE END-TO-END TEST SUITE");
  console.log("==========================================================\n");

  await connection();

  const ts = Date.now();
  const secret = process.env.JWT_SECRET || "arpit123";

  const alice = await UserModel.create({
    fullName: "Alice Presence",
    userId: `alice_pres_${ts}`,
    email: `alice_pres_${ts}@example.com`,
    mobileNumber: `+1555101${String(ts).slice(-4)}`,
    avatarUrl: "/uploads/alice-avatar.jpg",
    showLivePresence: true,
    isEmailVerified: true,
    isMobileVerified: true,
  });

  const bob = await UserModel.create({
    fullName: "Bob Presence",
    userId: `bob_pres_${ts}`,
    email: `bob_pres_${ts}@example.com`,
    mobileNumber: `+1555102${String(ts).slice(-4)}`,
    avatarUrl: null, // missing photo fallback check
    showLivePresence: true,
    isEmailVerified: true,
    isMobileVerified: true,
  });

  const charlie = await UserModel.create({
    fullName: "Charlie Presence",
    userId: `charlie_pres_${ts}`,
    email: `charlie_pres_${ts}@example.com`,
    mobileNumber: `+1555103${String(ts).slice(-4)}`,
    avatarUrl: "/uploads/charlie-avatar.jpg",
    showLivePresence: true,
    isEmailVerified: true,
    isMobileVerified: true,
  });

  const signToken = (u) =>
    jwt.sign(
      { userId: u._id, id: u._id, username: u.userId, name: u.fullName },
      secret,
      { expiresIn: "1h" }
    );

  const tokenAlice = signToken(alice);
  const tokenBob = signToken(bob);
  const tokenCharlie = signToken(charlie);

  const serverProc = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      PRESENCE_HEARTBEAT_TIMEOUT_MS: "5000",
      PRESENCE_SWEEP_INTERVAL_MS: "2000",
      PRESENCE_TYPING_TIMEOUT_MS: "1600",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const socketsToClose = [];
  const connectClient = async (token) => {
    const s = ClientIO(BASE_URL, { auth: { token }, transports: ["websocket"] });
    socketsToClose.push(s);
    await waitForEvent(s, "connect");
    return s;
  };

  try {
    await waitForServer(BASE_URL);
    console.log(`✅ Test backend running on ${BASE_URL}\n`);

    const sockA1 = await connectClient(tokenAlice);
    const sockB = await connectClient(tokenBob);
    const sockC = await connectClient(tokenCharlie);

    // 1. Only User A opens chat -> no mutual presence photo
    console.log("▶ TEST 1: Single user entering chat does not activate mutual presence...");
    let unexpectedPresence = false;
    const singleListener = (e) => {
      if (e.active) unexpectedPresence = true;
    };
    sockA1.on("chat:presence", singleListener);
    const enterARes = await emitWithAck(sockA1, "chat:enter", { peerId: String(bob._id) });
    assert.strictEqual(enterARes.success, true);
    assert.strictEqual(enterARes.active, false);
    await delay(250);
    sockA1.off("chat:presence", singleListener);
    assert.strictEqual(unexpectedPresence, false, "Mutual presence should remain inactive with 1 user");
    console.log("  ✅ PASS");

    // 2. Spoofed / forged conversationId validation
    console.log("\n▶ TEST 2: Reject spoofed conversationId or non-participant peer...");
    const fakeConvRes = await emitWithAck(sockC, "chat:enter", {
      conversationId: `dm:${alice._id}:${bob._id}`,
    });
    assert.strictEqual(fakeConvRes.success, false);
    assert.strictEqual(fakeConvRes.reason, "invalid_conversation");
    console.log("  ✅ PASS");

    // 3. Both User A and User B open same chat -> mutual presence activates with actual photo / null fallback
    console.log("\n▶ TEST 3: Mutual presence activates when both users open shared chat...");
    const pAPromise = waitForEvent(sockA1, "chat:presence", (e) => e.active === true);
    const pBPromise = waitForEvent(sockB, "chat:presence", (e) => e.active === true);
    await emitWithAck(sockB, "chat:enter", { peerId: String(alice._id) });

    const [pA, pB] = await Promise.all([pAPromise, pBPromise]);
    assert.strictEqual(pA.peer.id, String(bob._id));
    assert.strictEqual(pA.peer.avatarUrl, null);
    assert.strictEqual(pA.peer.hasAvatar, false);
    assert.strictEqual(pB.peer.id, String(alice._id));
    assert.strictEqual(pB.peer.avatarUrl, "/uploads/alice-avatar.jpg");
    assert.strictEqual(pB.peer.hasAvatar, true);
    console.log("  ✅ PASS");

    // 4. Typing start, typing stop, and server typing timeout
    console.log("\n▶ TEST 4: Typing start/stop and server inactivity timeout...");
    const tStartPromise = waitForEvent(sockA1, "typing:update", (e) => e.isTyping === true);
    sockB.emit("typing:start", { peerId: String(alice._id), conversationId: pB.conversationId });
    const tStart = await tStartPromise;
    assert.strictEqual(tStart.senderId, String(bob._id));

    const tStopPromise = waitForEvent(sockA1, "typing:update", (e) => e.isTyping === false);
    sockB.emit("typing:stop", { peerId: String(alice._id), conversationId: pB.conversationId });
    await tStopPromise;

    // Auto-timeout test (1600ms configured)
    const tAutoStartPromise = waitForEvent(sockA1, "typing:update", (e) => e.isTyping === true);
    sockB.emit("typing:start", { peerId: String(alice._id), conversationId: pB.conversationId });
    await tAutoStartPromise;
    const tAutoStop = await waitForEvent(
      sockA1,
      "typing:update",
      (e) => e.isTyping === false,
      3500
    );
    assert.strictEqual(tAutoStop.isTyping, false);
    console.log("  ✅ PASS");

    // 5. Multiple devices for Alice: sockA2 joins, sockA1 leaves -> Bob remains active until sockA2 leaves
    console.log("\n▶ TEST 5: Multi-device support...");
    const sockA2 = await connectClient(tokenAlice);
    const a2Enter = waitForEvent(sockA2, "chat:presence", (e) => e.active === true);
    await emitWithAck(sockA2, "chat:enter", { peerId: String(bob._id) });
    await a2Enter;

    let bobGotFalseWhileA2Active = false;
    const bobGuard = (e) => {
      if (e.active === false) bobGotFalseWhileA2Active = true;
    };
    sockB.on("chat:presence", bobGuard);
    await emitWithAck(sockA1, "chat:leave", { peerId: String(bob._id) });
    await delay(250);
    sockB.off("chat:presence", bobGuard);
    assert.strictEqual(bobGotFalseWhileA2Active, false, "Presence must remain active while A2 stays");
    console.log("  ✅ PASS");

    // 6. Switching conversations: Bob enters chat with Charlie -> Alice (A2) loses presence
    console.log("\n▶ TEST 6: Chat switching clears old presence...");
    const a2Gone = waitForEvent(sockA2, "chat:presence", (e) => e.active === false);
    await emitWithAck(sockB, "chat:enter", { peerId: String(charlie._id) });
    await a2Gone;
    console.log("  ✅ PASS");

    // 7. Reconnect & disconnect cleanup
    console.log("\n▶ TEST 7: Disconnect removes stale presence and reconnect restores...");
    const bEnterAlice = waitForEvent(sockB, "chat:presence", (e) => e.active === true);
    await emitWithAck(sockB, "chat:enter", { peerId: String(alice._id) });
    await bEnterAlice;

    const a2GoneOnDisc = waitForEvent(sockA2, "chat:presence", (e) => e.active === false);
    sockB.disconnect();
    await a2GoneOnDisc;

    const sockBReconn = await connectClient(tokenBob);
    const a2Restored = waitForEvent(sockA2, "chat:presence", (e) => e.active === true);
    const bRestored = waitForEvent(sockBReconn, "chat:presence", (e) => e.active === true);
    await emitWithAck(sockBReconn, "chat:enter", { peerId: String(alice._id) });
    await Promise.all([a2Restored, bRestored]);
    console.log("  ✅ PASS");

    // 8. Privacy setting toggle (`PATCH /user/profile` showLivePresence: false)
    console.log("\n▶ TEST 8: Live Chat Presence privacy toggle immediately hides mutual presence...");
    const a2PrivacyGone = waitForEvent(sockA2, "chat:presence", (e) => e.active === false);
    const bPrivacyGone = waitForEvent(sockBReconn, "chat:presence", (e) => e.active === false);
    const privacyOffRes = await fetch(`${BASE_URL}/user/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenBob}`,
      },
      body: JSON.stringify({ showLivePresence: false }),
    });
    const privacyOffJson = await privacyOffRes.json();
    assert.strictEqual(privacyOffRes.status, 200);
    assert.strictEqual(privacyOffJson.user.showLivePresence, false);
    await Promise.all([a2PrivacyGone, bPrivacyGone]);

    // Turn back on -> immediately broadcasts active again since both are still in chat
    const a2PrivacyOn = waitForEvent(sockA2, "chat:presence", (e) => e.active === true);
    const privacyOnRes = await fetch(`${BASE_URL}/user/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenBob}`,
      },
      body: JSON.stringify({ showLivePresence: true }),
    });
    assert.strictEqual(privacyOnRes.status, 200);
    await a2PrivacyOn;
    console.log("  ✅ PASS");

    // 9. Blocking terminates mutual presence immediately
    console.log("\n▶ TEST 9: Blocking immediately terminates mutual presence...");
    const bBlockedGone = waitForEvent(sockBReconn, "chat:presence", (e) => e.active === false);
    const blockRes = await fetch(`${BASE_URL}/api/blocks/${bob._id}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    assert.strictEqual(blockRes.status, 201);
    await bBlockedGone;

    const unblockRes = await fetch(`${BASE_URL}/api/blocks/${bob._id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    assert.strictEqual(unblockRes.status, 200);
    console.log("  ✅ PASS");

    // 10. Heartbeat keep-alive & expiration sweep
    console.log("\n▶ TEST 10: Heartbeat expiration cleans up silent clients...");
    const bWaitAgain = waitForEvent(sockBReconn, "chat:presence", (e) => e.active === true);
    const a2WaitAgain = waitForEvent(sockA2, "chat:presence", (e) => e.active === true);
    await emitWithAck(sockA2, "chat:enter", { peerId: String(bob._id) });
    await emitWithAck(sockBReconn, "chat:enter", { peerId: String(alice._id) });
    await Promise.all([bWaitAgain, a2WaitAgain]);

    // Keep Alice alive with heartbeats while Bob stops heartbeating -> Bob expires after ~5s
    const hbTimer = setInterval(() => {
      sockA2.emit("chat:heartbeat", { peerId: String(bob._id) });
    }, 1500);
    try {
      const expiredNotice = await waitForEvent(
        sockA2,
        "chat:presence",
        (e) => e.active === false,
        9000
      );
      assert.strictEqual(expiredNotice.active, false);
    } finally {
      clearInterval(hbTimer);
    }
    console.log("  ✅ PASS");

    console.log("\n==========================================================");
    console.log("   ALL 10 TAVRA LIVE PRESENCE TESTS PASSED ✅");
    console.log("==========================================================");
  } finally {
    for (const s of socketsToClose) {
      try {
        s.disconnect();
      } catch {
        // ignore
      }
    }
    serverProc.kill("SIGTERM");
    await BlockedUserModel.deleteMany({
      $or: [
        { blockerId: { $in: [alice._id, bob._id, charlie._id] } },
        { blockedUserId: { $in: [alice._id, bob._id, charlie._id] } },
      ],
    });
    await UserModel.deleteMany({
      _id: { $in: [alice._id, bob._id, charlie._id] },
    });
    await mongoose.disconnect();
  }
}

runPresenceTests().catch((err) => {
  console.error("\n❌ PRESENCE TEST SUITE FAILED:", err);
  process.exit(1);
});
