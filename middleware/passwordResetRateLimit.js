const attempts = new Map();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 10;

export const rateLimitPasswordReset = (req, res, next) => {
  const now = Date.now();
  for (const [ip, entry] of attempts) {
    if (entry.resetAt <= now) attempts.delete(ip);
  }

  const ip = req.ip || "unknown";
  const entry = attempts.get(ip);
  if (entry && entry.count >= MAX_ATTEMPTS) {
    return res.status(429).json({ message: "Too many password reset attempts. Try again later." });
  }

  attempts.set(ip, {
    count: (entry?.count || 0) + 1,
    resetAt: entry?.resetAt > now ? entry.resetAt : now + WINDOW_MS,
  });
  return next();
};
