// backend/test_location_messaging.js
// Automated verification script for Current Location Sharing:
// Validation, Auth, Idempotency, MongoDB Persistence, Real-time Socket.IO, Read Receipts, History API, and Delete.

process.env.NODE_ENV = "test";
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { io: ClientIO } = require("socket.io-client");

const connection = require("./config/db");
const UserModel = require("./model/userModel");
const GroupModel = require("./model/groupModel");
const MessageModel = require("./model/messageModel");

async function runLocationMessagingTests() {
  console.log("==========================================================");
  console.log("   CURRENT LOCATION SHARING TEST SUITE");
  console.log("==========================================================\n");

  await connection();

  const secret = process.env.JWT_SECRET || "arpit123";
  const serverUrl = "http://localhost:3690";
  const ts = Date.now();

  const alice = await UserModel.create({
    fullName: "Alice Loc",
    userId: `alice_loc_${ts}`,
    mobileNumber: `+1555100${String(ts).slice(-4)}`,
    email: `alice_loc_${ts}@example.com`,
    password: "Password123!",
    isEmailVerified: true,
  });

  const bob = await UserModel.create({
    fullName: "Bob Loc",
    userId: `bob_loc_${ts}`,
    mobileNumber: `+1555200${String(ts).slice(-4)}`,
    email: `bob_loc_${ts}@example.com`,
    password: "Password123!",
    isEmailVerified: true,
  });

  const mallory = await UserModel.create({
    fullName: "Mallory Loc",
    userId: `mallory_loc_${ts}`,
    mobileNumber: `+1555300${String(ts).slice(-4)}`,
    email: `mallory_loc_${ts}@example.com`,
    password: "Password123!",
    isEmailVerified: true,
  });

  const group = await GroupModel.create({
    name: `Loc Group ${ts}`,
    createdBy: alice._id,
    members: [
      { userId: alice._id, role: "admin" },
      { userId: bob._id, role: "member" },
    ],
  });

  const sign = (u) =>
    jwt.sign(
      { userId: u._id, id: u._id, username: u.userId, name: u.fullName },
      secret,
      { expiresIn: "1h" }
    );

  const tokenAlice = sign(alice);
  const tokenBob = sign(bob);
  const tokenMallory = sign(mallory);

  let socketAlice;
  let socketBob;
  let socketMallory;

  try {
    socketAlice = ClientIO(serverUrl, { auth: { token: tokenAlice }, transports: ["websocket"] });
    socketBob = ClientIO(serverUrl, { auth: { token: tokenBob }, transports: ["websocket"] });
    socketMallory = ClientIO(serverUrl, { auth: { token: tokenMallory }, transports: ["websocket"] });

    await Promise.all([
      new Promise((res, rej) => {
        socketAlice.on("connect", res);
        socketAlice.on("connect_error", rej);
      }),
      new Promise((res, rej) => {
        socketBob.on("connect", res);
        socketBob.on("connect_error", rej);
      }),
      new Promise((res, rej) => {
        socketMallory.on("connect", res);
        socketMallory.on("connect_error", rej);
      }),
    ]);

    // 1. Valid location message + real-time delivery + receipts
    console.log("▶ TEST 1: Valid location message, MongoDB persistence & real-time delivery...");
    const bobRecvPromise = new Promise((res) => socketBob.once("receive_message", res));
    const aliceSentPromise = new Promise((res) => socketAlice.once("message_sent", res));

    const tempId1 = `temp-loc-${ts}-1`;
    const capturedAt = new Date().toISOString();
    socketAlice.emit("send_message", {
      clientTempId: tempId1,
      senderId: mallory._id.toString(), // Spoofed senderId should be ignored in favor of JWT
      receiverId: bob._id.toString(),
      messageType: "location",
      text: "",
      location: {
        latitude: 23.0225,
        longitude: 72.5714,
        address: "SG Highway, Ahmedabad, Gujarat 380054",
        accuracy: 12.4,
        capturedAt,
      },
    });

    const [sentAck, recvMsg] = await Promise.all([aliceSentPromise, bobRecvPromise]);
    if (
      sentAck.clientTempId !== tempId1 ||
      sentAck.senderId !== alice._id.toString() ||
      recvMsg.messageType !== "location" ||
      recvMsg.location?.latitude !== 23.0225 ||
      recvMsg.location?.longitude !== 72.5714 ||
      recvMsg.location?.address !== "SG Highway, Ahmedabad, Gujarat 380054"
    ) {
      throw new Error(`Unexpected location payload: sent=${JSON.stringify(sentAck)}, recv=${JSON.stringify(recvMsg)}`);
    }
    console.log("  ✅ PASS: Location saved, spoofed senderId ignored, real-time delivered");

    // 2. Delivery and Read receipts
    console.log("\n▶ TEST 2: Delivery and read receipts for location message...");
    const deliveredUpdate = new Promise((res) => socketAlice.once("message_status_update", res));
    socketBob.emit("message_delivered", { messageId: recvMsg._id });
    const deliv = await deliveredUpdate;
    if (deliv.status !== "delivered") {
      throw new Error(`Expected delivered status, got ${deliv.status}`);
    }

    const seenUpdate = new Promise((res) => socketAlice.once("messages_seen", res));
    socketBob.emit("mark_messages_seen", { contactId: alice._id.toString(), messageId: recvMsg._id });
    const seen = await seenUpdate;
    if (seen.status !== "seen") {
      throw new Error(`Expected seen status, got ${seen.status}`);
    }
    console.log("  ✅ PASS: Location message status transitioned sent -> delivered -> seen");

    // 3. Idempotency (duplicate clientTempId)
    console.log("\n▶ TEST 3: Idempotency check on duplicate clientTempId...");
    const dupAckPromise = new Promise((res) => socketAlice.once("message_sent", res));
    socketAlice.emit("send_message", {
      clientTempId: tempId1,
      receiverId: bob._id.toString(),
      messageType: "location",
      location: {
        latitude: 23.0225,
        longitude: 72.5714,
      },
    });
    const dupAck = await dupAckPromise;
    const countSameTemp = await MessageModel.countDocuments({
      senderId: alice._id,
      clientTempId: tempId1,
    });
    if (dupAck._id !== sentAck._id || countSameTemp !== 1) {
      throw new Error(`Duplicate message created: count=${countSameTemp}`);
    }
    console.log("  ✅ PASS: Duplicate clientTempId did not create a second DB document");

    // 4. Server-side validation rejects invalid location messages
    console.log("\n▶ TEST 4: Server-side coordinate and payload validation...");
    const invalidPayloads = [
      { latitude: 95, longitude: 72.5 },
      { latitude: 23.0, longitude: -185 },
      { latitude: "23.0", longitude: 72.5 },
      { latitude: 23.0, longitude: 72.5, accuracy: -5 },
      null,
    ];

    for (let i = 0; i < invalidPayloads.length; i += 1) {
      const errPromise = new Promise((res) => socketAlice.once("message_error", res));
      socketAlice.emit("send_message", {
        clientTempId: `temp-invalid-${ts}-${i}`,
        receiverId: bob._id.toString(),
        messageType: "location",
        location: invalidPayloads[i],
      });
      const err = await errPromise;
      if (!err?.message) {
        throw new Error(`Expected validation error for payload index ${i}`);
      }
    }
    console.log("  ✅ PASS: All invalid coordinate/metadata payloads rejected");

    // 5. Chat history & conversations summary API
    console.log("\n▶ TEST 5: History API & Conversations Summary privacy preview...");
    const histRes = await fetch(`${serverUrl}/messages/${alice._id}`, {
      headers: { Authorization: `Bearer ${tokenBob}` },
    });
    const histJson = await histRes.json();
    const foundHist = (histJson.data || []).find((m) => m._id === sentAck._id);
    if (!foundHist || foundHist.messageType !== "location" || foundHist.location?.latitude !== 23.0225) {
      throw new Error(`Location missing from chat history: ${JSON.stringify(histJson)}`);
    }

    const convRes = await fetch(`${serverUrl}/messages/conversations`, {
      headers: { Authorization: `Bearer ${tokenBob}` },
    });
    const convJson = await convRes.json();
    const convWithAlice = (convJson.data || []).find((c) => c.contactId === alice._id.toString());
    if (!convWithAlice || convWithAlice.lastMessage !== "📍 Location") {
      throw new Error(`Unexpected conversation preview: ${JSON.stringify(convWithAlice)}`);
    }
    console.log("  ✅ PASS: History persisted and preview shows '📍 Location' without leaking coordinates");

    // 6. Group location message & non-member rejection
    console.log("\n▶ TEST 6: Group location message & unauthorized sender rejection...");
    const malloryErrPromise = new Promise((res) => socketMallory.once("message_error", res));
    socketMallory.emit("send_message", {
      clientTempId: `temp-mallory-${ts}`,
      groupId: group._id.toString(),
      messageType: "location",
      location: { latitude: 19.076, longitude: 72.8777 },
    });
    const malloryErr = await malloryErrPromise;
    if (!malloryErr?.message?.includes("not a member")) {
      throw new Error(`Expected group membership rejection, got ${JSON.stringify(malloryErr)}`);
    }

    const groupBobRecv = new Promise((res) => socketBob.once("receive_message", res));
    socketAlice.emit("send_message", {
      clientTempId: `temp-grp-loc-${ts}`,
      groupId: group._id.toString(),
      messageType: "location",
      location: { latitude: 19.076, longitude: 72.8777, address: "Mumbai" },
    });
    const groupMsg = await groupBobRecv;
    if (groupMsg.messageType !== "location" || groupMsg.location?.address !== "Mumbai") {
      throw new Error(`Group location failed: ${JSON.stringify(groupMsg)}`);
    }
    console.log("  ✅ PASS: Group location delivered and non-member rejected");

    // 7. Delete for everyone clears location
    console.log("\n▶ TEST 7: Delete for everyone clears stored location...");
    const delPromise = new Promise((res) => socketBob.once("message_deleted", res));
    socketAlice.emit("delete_message", { messageId: sentAck._id, deleteType: "for_everyone" });
    await delPromise;
    const deletedDoc = await MessageModel.findById(sentAck._id).lean();
    if (!deletedDoc?.isDeletedForEveryone || deletedDoc.location !== null) {
      throw new Error(`Location not cleared after delete_for_everyone: ${JSON.stringify(deletedDoc)}`);
    }
    console.log("  ✅ PASS: Location cleared after delete for everyone");

    // 8. Live Location Sharing (15m / 1h / 8h validation, real-time update, unauthorized rejection, manual stop)
    console.log("\n▶ TEST 8: Live location creation, duration validation, real-time update & stop...");
    const badLiveErrPromise = new Promise((res) => socketAlice.once("message_error", res));
    socketAlice.emit("send_message", {
      clientTempId: `temp-live-bad-${ts}`,
      receiverId: bob._id.toString(),
      messageType: "location",
      location: {
        latitude: 23.0225,
        longitude: 72.5714,
        isLive: true,
        durationMinutes: 30, // Invalid: only 15, 60, 480 allowed
      },
    });
    const badLiveErr = await badLiveErrPromise;
    if (!badLiveErr?.message?.includes("15, 60, or 480")) {
      throw new Error(`Expected live duration validation error, got ${JSON.stringify(badLiveErr)}`);
    }

    const bobLiveRecv = new Promise((res) => socketBob.once("receive_message", res));
    const aliceLiveSent = new Promise((res) => socketAlice.once("message_sent", res));
    socketAlice.emit("send_message", {
      clientTempId: `temp-live-ok-${ts}`,
      receiverId: bob._id.toString(),
      messageType: "location",
      location: {
        latitude: 23.0225,
        longitude: 72.5714,
        accuracy: 8.5,
        isLive: true,
        durationMinutes: 15,
        comment: "On my way!",
      },
    });
    const [liveSentAck, liveRecvMsg] = await Promise.all([aliceLiveSent, bobLiveRecv]);
    if (
      !liveSentAck.location?.isLive ||
      liveSentAck.location?.durationMinutes !== 15 ||
      !liveSentAck.location?.expiresAt ||
      liveRecvMsg.location?.comment !== "On my way!"
    ) {
      throw new Error(`Live location payload mismatch: ${JSON.stringify(liveSentAck)}`);
    }

    // Verify conversation preview shows "📍 Live location"
    const convLiveRes = await fetch(`${serverUrl}/messages/conversations`, {
      headers: { Authorization: `Bearer ${tokenBob}` },
    });
    const convLiveJson = await convLiveRes.json();
    const convLiveAlice = (convLiveJson.data || []).find((c) => c.contactId === alice._id.toString());
    if (!convLiveAlice || convLiveAlice.lastMessage !== "📍 Live location") {
      throw new Error(`Expected '📍 Live location' preview, got ${JSON.stringify(convLiveAlice)}`);
    }

    // Unauthorized live update from Mallory rejected
    const malloryLiveErrPromise = new Promise((res) => socketMallory.once("message_error", res));
    socketMallory.emit("live_location:update", {
      messageId: liveSentAck._id,
      latitude: 23.05,
      longitude: 72.58,
    });
    const malloryLiveErr = await malloryLiveErrPromise;
    if (!malloryLiveErr?.message?.includes("Not authorized")) {
      throw new Error(`Expected unauthorized live update rejection, got ${JSON.stringify(malloryLiveErr)}`);
    }

    // Real-time update from Alice reaches Bob
    const bobLiveUpdatePromise = new Promise((res) => socketBob.once("live_location:updated", res));
    socketAlice.emit("live_location:update", {
      messageId: liveSentAck._id,
      latitude: 23.0312,
      longitude: 72.5801,
      accuracy: 6.2,
      heading: 90,
      speed: 4.5,
    });
    const liveUpdateEvt = await bobLiveUpdatePromise;
    if (
      liveUpdateEvt.messageId !== liveSentAck._id ||
      liveUpdateEvt.location?.latitude !== 23.0312 ||
      liveUpdateEvt.location?.longitude !== 72.5801 ||
      liveUpdateEvt.location?.heading !== 90
    ) {
      throw new Error(`Unexpected live_location:updated payload: ${JSON.stringify(liveUpdateEvt)}`);
    }

    // Manual stop reaches Bob
    const bobLiveStopPromise = new Promise((res) => socketBob.once("live_location:stopped", res));
    socketAlice.emit("live_location:stop", { messageId: liveSentAck._id });
    const liveStopEvt = await bobLiveStopPromise;
    if (!liveStopEvt.location?.isStopped || !liveStopEvt.location?.stoppedAt) {
      throw new Error(`Live location stop did not mark isStopped: ${JSON.stringify(liveStopEvt)}`);
    }
    console.log("  ✅ PASS: Live location validation, preview, real-time update, auth check & stop verified");

    console.log("\n==========================================================");
    console.log("   ALL LOCATION SHARING BACKEND TESTS PASSED!");
    console.log("==========================================================");
  } finally {
    socketAlice?.disconnect();
    socketBob?.disconnect();
    socketMallory?.disconnect();

    await MessageModel.deleteMany({
      $or: [
        { senderId: { $in: [alice._id, bob._id, mallory._id] } },
        { receiverId: { $in: [alice._id, bob._id, mallory._id] } },
        { groupId: group._id },
      ],
    });
    await GroupModel.deleteOne({ _id: group._id });
    await UserModel.deleteMany({ _id: { $in: [alice._id, bob._id, mallory._id] } });
    await mongoose.disconnect();
  }
}

runLocationMessagingTests().catch((err) => {
  console.error("\n❌ LOCATION TEST SUITE FAILED:", err);
  process.exit(1);
});
