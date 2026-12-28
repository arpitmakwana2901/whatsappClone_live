// backend/test_block_system.js
// End-to-end verification suite for WhatsApp-style Block & Unblock system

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
const MessageModel = require("./model/messageModel");
const CallModel = require("./model/callModel");
const BlockedUserModel = require("./model/blockedUserModel");
const { checkBlockStatus } = require("./services/blockService");
const { sendMessagePushNotification, sendCallPushNotification } = require("./services/pushService");

const TEST_PORT = 3699;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("Timed out waiting for test server to become healthy");
}

function emitWithAck(socket, event, payload) {
  return new Promise((resolve) => {
    socket.emit(event, payload, (ack) => resolve(ack));
  });
}

function waitForEvent(socket, event, predicate = () => true, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for socket event "${event}"`));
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

async function runBlockSystemTests() {
  console.log("==========================================================");
  console.log("   WHATSAPP-STYLE BLOCK & UNBLOCK SYSTEM TEST SUITE");
  console.log("==========================================================\n");

  await connection();

  const ts = Date.now();
  const secret = process.env.JWT_SECRET || "arpit123";

  const alice = await UserModel.create({
    fullName: "Alice Block Test",
    userId: `alice_blk_${ts}`,
    email: `alice_blk_${ts}@example.com`,
    mobileNumber: `+1555001${String(ts).slice(-4)}`,
    isEmailVerified: true,
    isMobileVerified: true,
  });

  const bob = await UserModel.create({
    fullName: "Bob Block Test",
    userId: `bob_blk_${ts}`,
    email: `bob_blk_${ts}@example.com`,
    mobileNumber: `+1555002${String(ts).slice(-4)}`,
    isEmailVerified: true,
    isMobileVerified: true,
    expoPushTokens: ["ExponentPushToken[fake-token-for-block-test]"],
  });

  const tokenAlice = jwt.sign(
    { userId: alice._id, id: alice._id, username: alice.userId, name: alice.fullName },
    secret,
    { expiresIn: "1h" }
  );
  const tokenBob = jwt.sign(
    { userId: bob._id, id: bob._id, username: bob.userId, name: bob.fullName },
    secret,
    { expiresIn: "1h" }
  );

  // Seed a pre-existing message to verify history is preserved after block & unblock
  const seedMessage = await MessageModel.create({
    senderId: alice._id,
    receiverId: bob._id,
    text: "Pre-block message history",
    messageType: "text",
    status: "seen",
  });

  const serverProc = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    env: { ...process.env, PORT: String(TEST_PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let socketAlice = null;
  let socketBob = null;

  try {
    await waitForServer(BASE_URL);
    console.log(`✅ Test backend running on ${BASE_URL}\n`);

    // 1. Auth & Validation checks
    console.log("▶ TEST 1: Auth, validation, and self-block prevention...");
    const unauthRes = await fetch(`${BASE_URL}/api/blocks`);
    assert.strictEqual(unauthRes.status, 401, "Expected 401 without JWT");

    const invalidIdRes = await fetch(`${BASE_URL}/api/blocks/not-an-id`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    assert.strictEqual(invalidIdRes.status, 400, "Expected 400 for invalid ObjectId");

    const selfBlockRes = await fetch(`${BASE_URL}/api/blocks/${alice._id}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    assert.strictEqual(selfBlockRes.status, 400, "Expected 400 for self-block");

    const missingUserId = new mongoose.Types.ObjectId();
    const notFoundRes = await fetch(`${BASE_URL}/api/blocks/${missingUserId}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    assert.strictEqual(notFoundRes.status, 404, "Expected 404 for unknown user");
    console.log("  ✅ PASS: Auth, ObjectId validation, self-block, and 404 checks passed");

    // 2. Connect sockets & start an active call, then block Bob and verify active call terminates
    console.log("\n▶ TEST 2: Active call termination on block + Block API + Duplicate prevention...");
    socketAlice = ClientIO(BASE_URL, { auth: { token: tokenAlice }, transports: ["websocket"] });
    socketBob = ClientIO(BASE_URL, { auth: { token: tokenBob }, transports: ["websocket"] });

    await Promise.all([
      new Promise((res, rej) => {
        socketAlice.once("connect", res);
        socketAlice.once("connect_error", rej);
      }),
      new Promise((res, rej) => {
        socketBob.once("connect", res);
        socketBob.once("connect_error", rej);
      }),
    ]);

    const callAck = await emitWithAck(socketAlice, "call:initiate", {
      receiverId: bob._id.toString(),
      callType: "voice",
    });
    assert.strictEqual(callAck.success, true, "Initial pre-block call should succeed");

    const callEndedPromise = waitForEvent(
      socketBob,
      "call:ended",
      (evt) => evt.callId === callAck.call.id
    );
    const blockEventPromise = waitForEvent(
      socketAlice,
      "block_status_updated",
      (evt) => evt.targetUserId === bob._id.toString() && evt.blockedByMe === true
    );

    const blockRes = await fetch(`${BASE_URL}/api/blocks/${bob._id}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    const blockJson = await blockRes.json();
    assert.strictEqual(blockRes.status, 201, `Expected 201 on block, got ${blockRes.status}`);
    assert.strictEqual(blockJson.success, true);
    assert.strictEqual(blockJson.data.blockedByMe, true);

    const [endedEvt, blockEvt] = await Promise.all([callEndedPromise, blockEventPromise]);
    assert.strictEqual(endedEvt.reason, "blocked");
    assert.strictEqual(blockEvt.isBlocked, true);

    // Duplicate block prevention
    const dupRes = await fetch(`${BASE_URL}/api/blocks/${bob._id}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    assert.strictEqual(dupRes.status, 409, "Expected 409 for duplicate block");
    console.log("  ✅ PASS: Active call terminated, block created (201), duplicate rejected (409)");

    // 3. GET /api/blocks & GET /api/blocks/:userId/status & checkBlockStatus
    console.log("\n▶ TEST 3: GET /api/blocks, GET /api/blocks/:userId/status, checkBlockStatus...");
    const listRes = await fetch(`${BASE_URL}/api/blocks`, {
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    const listJson = await listRes.json();
    assert.strictEqual(listRes.status, 200);
    assert.strictEqual(listJson.data.length, 1);
    assert.strictEqual(listJson.data[0].id, bob._id.toString());

    const statusAliceRes = await fetch(`${BASE_URL}/api/blocks/${bob._id}/status`, {
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    const statusAliceJson = await statusAliceRes.json();
    assert.strictEqual(statusAliceJson.data.isBlocked, true);
    assert.strictEqual(statusAliceJson.data.blockedByMe, true);
    assert.strictEqual(statusAliceJson.data.blockedByThem, false);

    const statusBobRes = await fetch(`${BASE_URL}/api/blocks/${alice._id}/status`, {
      headers: { Authorization: `Bearer ${tokenBob}` },
    });
    const statusBobJson = await statusBobRes.json();
    assert.strictEqual(statusBobJson.data.isBlocked, true);
    assert.strictEqual(statusBobJson.data.blockedByMe, false);
    assert.strictEqual(statusBobJson.data.blockedByThem, true);

    const svcStatus = await checkBlockStatus(alice._id, bob._id);
    assert.strictEqual(svcStatus.isBlocked, true);
    console.log("  ✅ PASS: Block list, directional status APIs, and checkBlockStatus verified");

    // 4. Prevent messaging (text, image, file, audio) in BOTH directions
    console.log("\n▶ TEST 4: Prevent text, image, file, and voice messages in both directions...");
    const blockedPayloads = [
      { messageType: "text", text: "Should be blocked text" },
      { messageType: "image", text: "", mediaUrl: "/uploads/fake.jpg" },
      { messageType: "file", text: "", mediaUrl: "/uploads/fake.mp4", fileName: "video.mp4" },
      { messageType: "audio", text: "", mediaUrl: "/uploads/fake.m4a", audioDuration: 3 },
    ];

    for (const payload of blockedPayloads) {
      const tempIdA = `temp-a-${Date.now()}-${Math.random()}`;
      const errPromiseA = waitForEvent(
        socketAlice,
        "message_error",
        (e) => e.clientTempId === tempIdA
      );
      socketAlice.emit("send_message", {
        ...payload,
        receiverId: bob._id.toString(),
        clientTempId: tempIdA,
      });
      const errA = await errPromiseA;
      assert.strictEqual(errA.code, "USER_BLOCKED");

      const tempIdB = `temp-b-${Date.now()}-${Math.random()}`;
      const errPromiseB = waitForEvent(
        socketBob,
        "message_error",
        (e) => e.clientTempId === tempIdB
      );
      socketBob.emit("send_message", {
        ...payload,
        receiverId: alice._id.toString(),
        clientTempId: tempIdB,
      });
      const errB = await errPromiseB;
      assert.strictEqual(errB.code, "USER_BLOCKED");
    }

    const totalMsgsWhileBlocked = await MessageModel.countDocuments({
      $or: [
        { senderId: alice._id, receiverId: bob._id },
        { senderId: bob._id, receiverId: alice._id },
      ],
    });
    assert.strictEqual(totalMsgsWhileBlocked, 1, "No blocked messages should be persisted");
    console.log("  ✅ PASS: All 4 message types blocked in both directions and not persisted");

    // 5. Prevent voice/video calls in both directions + push notifications skipped
    console.log("\n▶ TEST 5: Prevent voice/video calls in both directions & skip push notifications...");
    const bobCallAck = await emitWithAck(socketBob, "call:initiate", {
      receiverId: alice._id.toString(),
      callType: "video",
    });
    assert.strictEqual(bobCallAck.success, false);
    assert.strictEqual(bobCallAck.reason, "blocked");

    const restCallRes = await fetch(`${BASE_URL}/calls/initiate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenAlice}`,
      },
      body: JSON.stringify({ receiverId: bob._id.toString(), callType: "voice" }),
    });
    assert.strictEqual(restCallRes.status, 403);

    // Push notifications should return early without calling Expo when blocked
    await sendMessagePushNotification({
      senderId: alice._id.toString(),
      receiverId: bob._id.toString(),
      messagePayload: { id: "x", text: "Blocked push" },
    });
    await sendCallPushNotification({
      callerId: alice._id.toString(),
      receiverId: bob._id.toString(),
      callId: "x",
      roomName: "r",
      callType: "voice",
    });
    const bobAfterPushCheck = await UserModel.findById(bob._id, "expoPushTokens").lean();
    assert.strictEqual(
      bobAfterPushCheck.expoPushTokens.length,
      1,
      "Push should be skipped before contacting Expo when blocked"
    );
    console.log("  ✅ PASS: Calls blocked in both directions & push notifications suppressed");

    // 6. Existing chat history preserved
    console.log("\n▶ TEST 6: Verify pre-existing chat history preserved while blocked...");
    const histRes = await fetch(`${BASE_URL}/messages/${bob._id}`, {
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    const histJson = await histRes.json();
    assert.strictEqual(histRes.status, 200);
    assert.strictEqual(histJson.data.length, 1);
    assert.strictEqual(histJson.data[0].id, seedMessage._id.toString());
    console.log("  ✅ PASS: Existing chat history preserved");

    // 7. Unblock & verify blocked messages are NOT restored, and new messages/calls work
    console.log("\n▶ TEST 7: Unblock contact & verify future messaging/calls work without restoring blocked messages...");
    const unblockRes = await fetch(`${BASE_URL}/api/blocks/${bob._id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    const unblockJson = await unblockRes.json();
    assert.strictEqual(unblockRes.status, 200);
    assert.strictEqual(unblockJson.data.isBlocked, false);

    // Second unblock returns 404
    const unblockAgainRes = await fetch(`${BASE_URL}/api/blocks/${bob._id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    assert.strictEqual(unblockAgainRes.status, 404);

    // History still only has 1 pre-block message (none of the blocked messages restored)
    const histAfterUnblockRes = await fetch(`${BASE_URL}/messages/${bob._id}`, {
      headers: { Authorization: `Bearer ${tokenAlice}` },
    });
    const histAfterUnblockJson = await histAfterUnblockRes.json();
    assert.strictEqual(histAfterUnblockJson.data.length, 1);

    // Send a new message after unblock -> succeeds
    const afterTempId = `temp-after-${Date.now()}`;
    const receivePromise = waitForEvent(
      socketAlice,
      "receive_message",
      (m) => m.clientTempId === afterTempId
    );
    socketBob.emit("send_message", {
      messageType: "text",
      text: "Hello after unblock!",
      receiverId: alice._id.toString(),
      clientTempId: afterTempId,
    });
    const deliveredAfterUnblock = await receivePromise;
    assert.strictEqual(deliveredAfterUnblock.text, "Hello after unblock!");

    // Initiate call after unblock -> succeeds
    const postUnblockCallAck = await emitWithAck(socketAlice, "call:initiate", {
      receiverId: bob._id.toString(),
      callType: "voice",
    });
    assert.strictEqual(postUnblockCallAck.success, true);
    await emitWithAck(socketAlice, "call:end", { callId: postUnblockCallAck.call.id });

    console.log("  ✅ PASS: Unblock succeeded, blocked messages not restored, messaging & calls work again");
    console.log("\n==========================================================");
    console.log("   🎉 ALL BLOCK & UNBLOCK TESTS PASSED SUCCESSFULLY!");
    console.log("==========================================================\n");
  } finally {
    if (socketAlice) socketAlice.disconnect();
    if (socketBob) socketBob.disconnect();
    serverProc.kill("SIGTERM");

    await Promise.all([
      BlockedUserModel.deleteMany({ $or: [{ blockerId: alice._id }, { blockerId: bob._id }] }),
      MessageModel.deleteMany({ $or: [{ senderId: alice._id }, { senderId: bob._id }] }),
      CallModel.deleteMany({ $or: [{ callerId: alice._id }, { callerId: bob._id }] }),
      UserModel.deleteMany({ _id: { $in: [alice._id, bob._id] } }),
    ]);
    await mongoose.disconnect();
  }
}

runBlockSystemTests().catch((err) => {
  console.error("\n❌ BLOCK SYSTEM TEST FAILED:", err);
  process.exit(1);
});
