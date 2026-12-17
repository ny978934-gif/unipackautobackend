import assert from "node:assert/strict";
import { createServer } from "node:http";
import express from "express";
import nodemailer from "nodemailer";
import test from "node:test";
import Admin from "../models/Admin.js";
import User from "../models/User.js";
import authRoutes from "../routes/authRoutes.js";
import userRoutes from "../routes/userRoutes.js";
import { verifyPassword as verifyAdminPassword } from "../middleware/adminAuth.js";
import { verifyPassword as verifyUserPassword } from "../middleware/userAuth.js";
import {
  createPasswordResetToken,
  hashPasswordResetToken,
  PASSWORD_RESET_TTL_MS,
} from "../services/passwordReset.js";

process.env.JWT_SECRET = "test-only-secret-with-at-least-32-characters";

test("admin and customer password resets use expiring, hashed, single-use tokens", async () => {
  const exactLifetime = createPasswordResetToken(1000);
  assert.equal(exactLifetime.expiresAt.getTime(), 1000 + PASSWORD_RESET_TTL_MS);

  const savedEnv = {
    CLIENT_ORIGIN: process.env.CLIENT_ORIGIN,
    CLIENT_URL: process.env.CLIENT_URL,
    GMAIL_USER: process.env.GMAIL_USER,
    GMAIL_APP_PASSWORD: process.env.GMAIL_APP_PASSWORD,
    ADMIN_EMAIL: process.env.ADMIN_EMAIL,
  };
  process.env.CLIENT_ORIGIN = "https://website.example";
  delete process.env.CLIENT_URL;
  process.env.GMAIL_USER = "sender@example.com";
  process.env.GMAIL_APP_PASSWORD = "abcdefghijklmnop";
  process.env.ADMIN_EMAIL = "owner@example.com";

  let admin = {
    _id: "507f1f77bcf86cd799439011",
    email: "admin@example.com",
    passwordHash: "old-admin-hash",
  };
  let user = {
    _id: "507f1f77bcf86cd799439012",
    email: "customer@example.com",
    status: "active",
    deletedAt: null,
    authVersion: 3,
    passwordHash: "old-customer-hash",
  };
  let portalUser = {
    _id: "507f1f77bcf86cd799439013",
    email: "portal@example.com",
    status: "active",
    deletedAt: null,
    authVersion: 1,
    managedByAdmin: true,
    passwordHash: "old-portal-hash",
  };
  const emails = [];
  const originals = {
    adminFindOne: Admin.findOne,
    adminUpdateOne: Admin.updateOne,
    adminFindOneAndUpdate: Admin.findOneAndUpdate,
    userFindOne: User.findOne,
    userUpdateOne: User.updateOne,
    userFindOneAndUpdate: User.findOneAndUpdate,
    createTransport: nodemailer.createTransport,
  };
  const applyUpdate = (record, update) => {
    Object.assign(record, update.$set || {});
    for (const key of Object.keys(update.$unset || {})) delete record[key];
    if (update.$inc) {
      for (const [key, amount] of Object.entries(update.$inc)) {
        record[key] = (record[key] || 0) + amount;
      }
    }
  };
  const matchesToken = (record, filter) =>
    record.passwordResetTokenHash === filter.passwordResetTokenHash &&
    record.passwordResetExpiresAt > filter.passwordResetExpiresAt.$gt;
  const createFindOneAndUpdate = (getRecord) => async (filter, update) => {
    const record = getRecord();
    if (!matchesToken(record, filter)) return null;
    applyUpdate(record, update);
    return record;
  };

  Admin.findOne = async ({ email }) => admin?.email === email ? admin : null;
  Admin.updateOne = async (filter, update) => {
    if (filter.passwordResetTokenHash && admin?.passwordResetTokenHash !== filter.passwordResetTokenHash) {
      return { modifiedCount: 0 };
    }
    if (filter._id !== admin?._id) return { modifiedCount: 0 };
    applyUpdate(admin, update);
    return { modifiedCount: 1 };
  };
  Admin.findOneAndUpdate = createFindOneAndUpdate(() => admin);
  User.findOne = ({ email }) => ({
    select: async () => [user, portalUser].find((record) => record?.email === email) || null,
  });
  User.updateOne = async (filter, update) => {
    const record = [user, portalUser].find((entry) => entry?._id === filter._id);
    if (!record || (filter.passwordResetTokenHash && record.passwordResetTokenHash !== filter.passwordResetTokenHash)) {
      return { modifiedCount: 0 };
    }
    applyUpdate(record, update);
    return { modifiedCount: 1 };
  };
  User.findOneAndUpdate = async (filter, update) => {
    const record = [user, portalUser].find((entry) => matchesToken(entry, filter));
    if (!record) return null;
    applyUpdate(record, update);
    return record;
  };
  nodemailer.createTransport = () => ({
    sendMail: async (message) => {
      emails.push(message);
      return { accepted: [message.to], messageId: "test-message" };
    },
  });

  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRoutes);
  app.use("/api/users", userRoutes);
  const server = createServer(app);

  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const post = async (path, body) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Connection: "close" },
        body: JSON.stringify(body),
      });
      return { status: response.status, data: await response.json() };
    };

    const makeResetRequest = async (route, email) => {
      const before = Date.now();
      const response = await post(route, { email });
      assert.equal(response.status, 202);
      assert.match(response.data.message, /If an account with that email exists/);
      const message = emails.at(-1);
      const token = message.text.match(/reset-password#([A-Za-z0-9_-]{43})/)?.[1];
      assert.ok(token);
      return { token, message, before };
    };

    const adminRequest = await makeResetRequest("/api/auth/forgot-password", "admin@example.com");
    assert.match(adminRequest.message.text, /administrator password/);
    assert.match(adminRequest.message.text, /https:\/\/website\.example\/admin\/reset-password#/);
    assert.equal(admin.passwordResetTokenHash, hashPasswordResetToken(adminRequest.token));
    assert.notEqual(admin.passwordResetTokenHash, adminRequest.token);
    assert.ok(admin.passwordResetExpiresAt.getTime() >= adminRequest.before + PASSWORD_RESET_TTL_MS);
    assert.ok(admin.passwordResetExpiresAt.getTime() <= Date.now() + PASSWORD_RESET_TTL_MS);

    const adminPassword = "new-admin-password-12!";
    const adminReset = await post("/api/auth/reset-password", {
      token: adminRequest.token,
      newPassword: adminPassword,
      confirmPassword: adminPassword,
    });
    assert.equal(adminReset.status, 200);
    assert.equal(await verifyAdminPassword(adminPassword, admin.passwordHash), true);
    assert.equal(admin.passwordResetTokenHash, undefined);
    assert.equal(admin.passwordResetExpiresAt, undefined);
    const reusedAdminToken = await post("/api/auth/reset-password", {
      token: adminRequest.token,
      newPassword: adminPassword,
      confirmPassword: adminPassword,
    });
    assert.equal(reusedAdminToken.status, 400);
    assert.equal(reusedAdminToken.data.message, "Reset link has expired. Please request a new one.");

    const customerRequest = await makeResetRequest("/api/users/forgot-password", "customer@example.com");
    assert.match(customerRequest.message.text, /customer password/);
    assert.match(customerRequest.message.text, /https:\/\/website\.example\/reset-password#/);
    assert.equal(user.passwordResetTokenHash, hashPasswordResetToken(customerRequest.token));
    assert.notEqual(user.passwordResetTokenHash, customerRequest.token);
    assert.ok(user.passwordResetExpiresAt.getTime() >= customerRequest.before + PASSWORD_RESET_TTL_MS);
    assert.ok(user.passwordResetExpiresAt.getTime() <= Date.now() + PASSWORD_RESET_TTL_MS);

    const customerPassword = "new-customer-password-12!";
    const customerReset = await post("/api/users/reset-password", {
      token: customerRequest.token,
      newPassword: customerPassword,
      confirmPassword: customerPassword,
    });
    assert.equal(customerReset.status, 200);
    assert.equal(await verifyUserPassword(customerPassword, user.passwordHash), true);
    assert.equal(user.authVersion, 4);
    assert.equal(user.passwordResetTokenHash, undefined);
    assert.equal(user.passwordResetExpiresAt, undefined);
    const reusedCustomerToken = await post("/api/users/reset-password", {
      token: customerRequest.token,
      newPassword: customerPassword,
      confirmPassword: customerPassword,
    });
    assert.equal(reusedCustomerToken.status, 400);
    assert.equal(reusedCustomerToken.data.message, "Reset link has expired. Please request a new one.");

    const expired = createPasswordResetToken(Date.now() - PASSWORD_RESET_TTL_MS - 1);
    user.passwordResetTokenHash = expired.tokenHash;
    user.passwordResetExpiresAt = expired.expiresAt;
    const expiredResponse = await post("/api/users/reset-password", {
      token: expired.token,
      newPassword: customerPassword,
      confirmPassword: customerPassword,
    });
    assert.equal(expiredResponse.status, 400);
    assert.equal(expiredResponse.data.message, "Reset link has expired. Please request a new one.");

    const portalRequest = await makeResetRequest("/api/users/forgot-password", "portal@example.com");
    assert.match(portalRequest.message.text, /https:\/\/website\.example\/admin\/portal-reset-password#/);
    assert.equal(portalUser.passwordResetTokenHash, hashPasswordResetToken(portalRequest.token));
    const portalPassword = "new-portal-password-12!";
    const portalReset = await post("/api/users/reset-password", {
      token: portalRequest.token,
      newPassword: portalPassword,
      confirmPassword: portalPassword,
    });
    assert.equal(portalReset.status, 200);
    assert.equal(await verifyUserPassword(portalPassword, portalUser.passwordHash), true);
    assert.equal(portalUser.authVersion, 2);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    Admin.findOne = originals.adminFindOne;
    Admin.updateOne = originals.adminUpdateOne;
    Admin.findOneAndUpdate = originals.adminFindOneAndUpdate;
    User.findOne = originals.userFindOne;
    User.updateOne = originals.userUpdateOne;
    User.findOneAndUpdate = originals.userFindOneAndUpdate;
    nodemailer.createTransport = originals.createTransport;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
