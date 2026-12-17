import { createHash, randomBytes } from "node:crypto";
import nodemailer from "nodemailer";
import { deliverEmailToRecipients, getEmailConfiguration } from "./quoteNotification.js";

export const PASSWORD_RESET_TTL_MS = 15 * 60 * 1000;

export const hashPasswordResetToken = (token) =>
  createHash("sha256").update(token).digest("hex");

export const createPasswordResetToken = (now = Date.now()) => {
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    tokenHash: hashPasswordResetToken(token),
    expiresAt: new Date(now + PASSWORD_RESET_TTL_MS),
  };
};

export const buildPasswordResetUrl = (accountType, token) => {
  const configuredOrigin = process.env.CLIENT_URL || process.env.CLIENT_ORIGIN?.split(",")[0]?.trim();
  const origin = configuredOrigin || (
    process.env.NODE_ENV === "production"
      ? "https://unipackauto.vercel.app"
      : "http://localhost:5173"
  );
  const url = new URL(origin);
  if (
    url.username ||
    url.password ||
    !["http:", "https:"].includes(url.protocol) ||
    (process.env.NODE_ENV === "production" && url.protocol !== "https:")
  ) {
    throw new Error("CLIENT_URL or CLIENT_ORIGIN must be a secure website origin.");
  }
  if (!["admin", "customer", "portal"].includes(accountType)) {
    throw new Error("Password reset account type is invalid.");
  }
  url.pathname = accountType === "admin"
    ? "/admin/reset-password"
    : accountType === "portal"
      ? "/admin/portal-reset-password"
      : "/reset-password";
  url.search = "";
  url.hash = token;
  return url.toString();
};

export const sendPasswordResetEmail = async (email, resetUrl, accountType) => {
  const { transport, from } = getEmailConfiguration();
  const transporter = nodemailer.createTransport(transport);
  const accountLabel = accountType === "admin" ? "administrator" : "customer";
  const message = {
    from,
    subject: "Reset your UnipackAuto password",
    text: [
      "We received a request to reset the password for your UnipackAuto account.",
      "",
      `Reset your ${accountLabel} password using this link:`,
      resetUrl,
      "",
      "This link expires in 15 minutes and can only be used once.",
      "If you did not request a password reset, you can ignore this email.",
    ].join("\n"),
    html: `<p>We received a request to reset the password for your UnipackAuto account.</p>
      <p><a href="${resetUrl}">Reset your ${accountLabel} password</a></p>
      <p>This link expires in 15 minutes and can only be used once.</p>
      <p>If you did not request a password reset, you can ignore this email.</p>`,
  };
  await deliverEmailToRecipients(transporter, message, [email]);
};
