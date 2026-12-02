import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";

const sessionTtlMs = 8 * 60 * 60 * 1000;
const attemptWindowMs = 15 * 60 * 1000;
const maxAttempts = 5;
const maxSessions = 200;
const digest = (value) => createHash("sha256").update(value).digest("hex");
const sameText = (left, right) => timingSafeEqual(
  createHash("sha256").update(String(left)).digest(),
  createHash("sha256").update(String(right)).digest(),
);

export function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64, { N: 16_384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 });
  return `scrypt:16384:8:1:${salt.toString("base64url")}:${derived.toString("base64url")}`;
}

export function verifyPassword(password, encoded) {
  if (typeof encoded !== "string") return false;
  const [, n, r, p, saltText, derivedText, extra] = encoded.split(":");
  if (extra !== undefined || n !== "16384" || r !== "8" || p !== "1" ||
      !/^[A-Za-z0-9_-]{20,24}$/.test(saltText ?? "") || !/^[A-Za-z0-9_-]{80,90}$/.test(derivedText ?? "")) return false;
  try {
    const salt = Buffer.from(saltText, "base64url");
    const expected = Buffer.from(derivedText, "base64url");
    const actual = scryptSync(password, salt, expected.length, { N: 16_384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 });
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function usernameValue(value) {
  const username = String(value ?? "").trim();
  if (!username || username.length > 80 || /[\r\n\0]/.test(username)) throw new Error("Zadejte platné přihlašovací jméno.");
  return username;
}

function passwordValue(value) {
  if (typeof value !== "string" || value.length < 12 || value.length > 256) {
    throw new Error("Heslo musí mít alespoň 12 a nejvýše 256 znaků.");
  }
  return value;
}

function userRow(user) {
  return { id: user.id, username: user.username, role: user.role, createdAt: user.createdAt };
}

export function createAuth({ username = "", passwordHash = "", users: savedUsers } = {}) {
  const users = Array.isArray(savedUsers)
    ? savedUsers.filter((user) => user && typeof user.id === "string" && typeof user.username === "string" &&
      typeof user.passwordHash === "string" && ["admin", "viewer"].includes(user.role) && user.active !== false)
      .map((user) => ({ ...user, active: true }))
    : username && passwordHash
      ? [{ id: randomUUID(), username: usernameValue(username), passwordHash, role: "admin", active: true, createdAt: new Date().toISOString() }]
      : [];
  const sessions = new Map();
  const attempts = new Map();
  const clean = (now) => {
    for (const [key, session] of sessions) if (session.expiresAt <= now) sessions.delete(key);
    for (const [key, entry] of attempts) if (entry.startedAt + attemptWindowMs <= now) attempts.delete(key);
  };
  const revokeUserSessions = (userId) => {
    for (const [key, session] of sessions) if (session.userId === userId) sessions.delete(key);
  };
  const issue = (userId) => {
    const now = Date.now();
    clean(now);
    if (sessions.size >= maxSessions) {
      const oldest = [...sessions].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (oldest) sessions.delete(oldest[0]);
    }
    const token = randomBytes(32).toString("base64url");
    sessions.set(digest(token), { userId, createdAt: now, expiresAt: now + sessionTtlMs });
    return token;
  };
  const current = (token) => {
    if (!users.length) return { id: "local", username: "local", role: "admin", local: true };
    if (typeof token !== "string") return null;
    const now = Date.now();
    clean(now);
    const session = sessions.get(digest(token));
    if (!session) return null;
    return users.find((user) => user.id === session.userId && user.active) ?? null;
  };
  const assertUniqueUsername = (username, exceptId) => {
    if (users.some((user) => user.id !== exceptId && user.username.toLocaleLowerCase("en-US") === username.toLocaleLowerCase("en-US"))) {
      throw new Error("Toto přihlašovací jméno už existuje.");
    }
  };

  return {
    get enabled() { return users.length > 0; },
    get username() { return users.find(({ role }) => role === "admin")?.username ?? ""; },
    get storedCredentials() { return { users: structuredClone(users) }; },
    authenticate(token) { return Boolean(current(token)); },
    user(token) {
      const user = current(token);
      return user ? userRow(user) : null;
    },
    login(loginName, password, address) {
      const now = Date.now();
      clean(now);
      const key = String(address || "unknown");
      const entry = attempts.get(key);
      if (entry?.count >= maxAttempts) throw new Error("Příliš mnoho pokusů. Zkuste to znovu za 15 minut.");
      const user = users.find((item) => sameText(loginName, item.username));
      const valid = Boolean(user && user.active && verifyPassword(password, user.passwordHash));
      if (!valid) {
        const next = entry?.startedAt + attemptWindowMs > now ? entry : { startedAt: now, count: 0 };
        next.count += 1;
        attempts.set(key, next);
        throw new Error("Přihlašovací jméno nebo heslo není správné.");
      }
      attempts.delete(key);
      return issue(user.id);
    },
    changePassword(token, currentPassword, loginName, newPassword) {
      const user = current(token);
      if (!user || user.local) throw new Error("Účet není přihlášen.");
      if (!verifyPassword(currentPassword, user.passwordHash)) throw new Error("Současné heslo není správné.");
      const cleanUsername = usernameValue(loginName);
      passwordValue(newPassword);
      assertUniqueUsername(cleanUsername, user.id);
      user.username = cleanUsername;
      user.passwordHash = hashPassword(newPassword);
      revokeUserSessions(user.id);
      attempts.clear();
      return issue(user.id);
    },
    listUsers() { return users.map(userRow).sort((a, b) => a.username.localeCompare(b.username, "cs")); },
    createUser({ username: requestedName, password, role }) {
      const cleanUsername = usernameValue(requestedName);
      passwordValue(password);
      if (!["admin", "viewer"].includes(role)) throw new Error("Vyberte roli administrátor nebo uživatel.");
      assertUniqueUsername(cleanUsername);
      const user = { id: randomUUID(), username: cleanUsername, passwordHash: hashPassword(password), role,
        active: true, createdAt: new Date().toISOString() };
      users.push(user);
      return userRow(user);
    },
    updateUser(id, { role, password } = {}, actorId) {
      const user = users.find((item) => item.id === id);
      if (!user) throw new Error("Uživatel nebyl nalezen.");
      if (user.id === actorId) throw new Error("Vlastní účet a roli spravujte přes změnu přihlašovacích údajů.");
      if (role !== undefined && !["admin", "viewer"].includes(role)) throw new Error("Neplatná role.");
      if (role !== undefined && user.role === "admin" && role !== "admin" && users.filter((item) => item.role === "admin").length <= 1) {
        throw new Error("Aplikace musí mít alespoň jednoho administrátora.");
      }
      if (password !== undefined && password !== "") user.passwordHash = hashPassword(passwordValue(password));
      if (role !== undefined) user.role = role;
      if (password) revokeUserSessions(user.id);
      return userRow(user);
    },
    deleteUser(id, actorId) {
      const index = users.findIndex((item) => item.id === id);
      if (index < 0) throw new Error("Uživatel nebyl nalezen.");
      const [user] = users.slice(index, index + 1);
      if (user.id === actorId) throw new Error("Svůj vlastní účet nemůžete odstranit.");
      if (user.role === "admin" && users.filter((item) => item.role === "admin").length <= 1) {
        throw new Error("Nelze odstranit posledního administrátora.");
      }
      users.splice(index, 1);
      revokeUserSessions(user.id);
      return userRow(user);
    },
    logout(token) { if (token) sessions.delete(digest(token)); },
    revokeAll() { sessions.clear(); },
  };
}
