/** Multi-user authentication and authorization.
 *
 * The prototype was single-user: one shared password checked against an
 * in-memory session map. The roadmap's cloud control plane needs real
 * identities, revocable server-side sessions, password resets, and
 * workspace-scoped roles, so all of that now lives in SQLite behind this
 * module. `/api/login` keeps working: first boot bootstraps an owner account
 * from DASHBOARD_PASSWORD so existing installs and tests are unaffected.
 *
 * Zero dependencies: passwords use node:crypto scrypt, sessions and reset
 * tokens are random ids stored only as SHA-256 hashes.
 */
import crypto from 'node:crypto';

export const ROLES = ['viewer', 'member', 'admin', 'owner'];
export const DEFAULT_WORKSPACE = 'default';
const OWNER_EMAIL = 'owner@localhost';
/** Which account a sign-in is about. A body with no email means the owner, so
 * a per-account guard keyed on the raw body would never see the guesses that
 * matter: they always name that one mailbox. */
export const resolveAccount = email => String(email || OWNER_EMAIL).trim().toLowerCase();
const SESSION_TTL_MS = 7 * 86400000;
const RESET_TTL_MS = 3600000;
const SCRYPT = {N: 16384, r: 8, p: 1};

const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const now = () => new Date().toISOString();
const rank = role => Math.max(0, ROLES.indexOf(role));

const refuse = (message, status) => { throw Object.assign(new Error(message), {status}); };
const MAX_WORKSPACES = 50;
const workspaceName = value => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);

export const hashPassword = password => {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64, SCRYPT).toString('hex');
  return `scrypt$${SCRYPT.N}$${salt}$${hash}`;
};
/** The same hash on the thread pool. scrypt is ~110 ms of CPU by design, and `scryptSync` holds the event loop for all of
 * it — measured: one hash stalled every other request for 121 ms. Every path a request can reach uses this one. */
export const hashPasswordAsync = password => {
  const salt = crypto.randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => crypto.scrypt(String(password), salt, 64, SCRYPT,
    (error, hash) => error ? reject(error) : resolve(`scrypt$${SCRYPT.N}$${salt}$${hash.toString('hex')}`)));
};
// The stored form is `scrypt$N$salt$hash`. Anything else fails verification.
const parseStored = stored => {
  const [scheme, n, salt, hash] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return null;
  return {salt, expected: Buffer.from(hash, 'hex'), options: {...SCRYPT, N: Number(n) || SCRYPT.N}};
};
const sameHash = (actual, expected) => {
  // A truncated or corrupt stored hash must fail verification, not throw a
  // RangeError from timingSafeEqual (which would turn a wrong password into a
  // 500 instead of a clean refusal).
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(actual, expected);
};
const verifyPassword = (password, stored) => {
  const parsed = parseStored(stored);
  if (!parsed) return false;
  return sameHash(crypto.scryptSync(String(password), parsed.salt, 64, parsed.options), parsed.expected);
};
/** The same check on the thread pool, so a sign-in does not hold the event loop for the length of the hash. */
const verifyPasswordAsync = (password, stored) => {
  const parsed = parseStored(stored);
  if (!parsed) return Promise.resolve(false);
  return new Promise((resolve, reject) => crypto.scrypt(String(password), parsed.salt, 64, parsed.options,
    (error, actual) => error ? reject(error) : resolve(sameHash(actual, parsed.expected))));
};
// Verified against when the address is unknown, so an unknown email costs the same as a wrong password. Built on first use
// rather than at import: it is a scrypt hash, and a module that blocks ~100 ms on load delays the whole server's start.
let dummyHash = null;
const DUMMY_HASH = () => (dummyHash ??= hashPassword(crypto.randomBytes(16).toString('hex')));
export const validEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(value || '').trim());

export class Auth {
  constructor(store) { this.store = store; }
  /** Create the owner account and default workspace on a brand-new install. With no password the account has
   * none (an empty hash matches nothing): the owner signs in with Google (OWNER_EMAIL) or sets one with
   * `npm run reset-password`. */
  ensureBootstrap(password = '') {
    if (this.store.get('SELECT id FROM users LIMIT 1')) return;
    const id = crypto.randomUUID();
    this.store.transaction(() => {
      this.store.run('INSERT INTO users (id,email,password_hash,created_at,verified_at) VALUES (?,?,?,?,?)', id, OWNER_EMAIL, password ? hashPassword(password) : '', now(), now());
      this.store.run('INSERT OR IGNORE INTO workspaces (id,name,created_at) VALUES (?,?,?)', DEFAULT_WORKSPACE, 'Primary workspace', now());
      this.store.run('INSERT INTO workspace_members (workspace_id,user_id,role,created_at) VALUES (?,?,?,?)', DEFAULT_WORKSPACE, id, 'owner', now());
    });
  }
  /** @returns {{ok:true,user,role,sessionId} | {ok:false,error,status}} */
  login({email, password}, meta = {}) {
    const found = this.accountFor(email);
    return this.finishLogin(found, verifyPassword(password, found.row ? found.row.password_hash : DUMMY_HASH()), meta);
  }
  /** `login`, with the password check on the thread pool. Same answers, same order of checks. */
  async loginAsync({email, password}, meta = {}) {
    const found = this.accountFor(email);
    return this.finishLogin(found, await verifyPasswordAsync(password, found.row ? found.row.password_hash : DUMMY_HASH()), meta);
  }
  /** A session for the owner of the first workspace, after Google proved the OWNER_EMAIL address
   * (src/google-owner.js). The same checks and the same session as a password sign-in. */
  loginOwner(meta = {}) {
    const id = this.ownerId();
    const row = id ? this.store.get('SELECT * FROM users WHERE id=? AND disabled_at IS NULL', id) : null;
    return this.finishLogin({row}, Boolean(row), meta);
  }
  /** The first owner of the first workspace, or null. */
  ownerId() {
    return this.store.get(`SELECT user_id AS id FROM workspace_members WHERE workspace_id=? AND role='owner' ORDER BY created_at LIMIT 1`, DEFAULT_WORKSPACE)?.id || null;
  }
  /** Whether the account can sign in with a password at all: none set (an owner who signs in with Google), or the
   * placeholder a restore writes (src/backup.js), is no password. */
  hasPassword(userId) {
    return Boolean(parseStored(this.store.get('SELECT password_hash AS hash FROM users WHERE id=?', userId)?.hash));
  }
  accountFor(email) {
    // Omitting the email keeps the single-owner behavior of the prototype:
    // one shared password for the bootstrapped owner account.
    const mail = resolveAccount(email);
    return {mail, row: this.store.get('SELECT * FROM users WHERE email=?', mail)};
  }
  finishLogin({row}, passwordOk, {ip, userAgent} = {}) {
    // One answer for an unknown address, a wrong password and a disabled
    // account, after the same amount of work, so sign-in cannot be used to
    // find out which addresses have accounts.
    const refused = {ok: false, error: 'Incorrect email or password.', status: 401};
    if (!passwordOk || !row || row.disabled_at) return refused;
    const workspaceId = this.homeWorkspace(row.id);
    if (!workspaceId) return {ok: false, error: 'This account is not in any workspace. Ask an admin to add you.', status: 403};
    // The cookie holds the id; the table holds only its hash, so neither the
    // database file nor the sessions list can be replayed as a login.
    const sessionId = crypto.randomBytes(32).toString('hex');
    this.store.run('INSERT INTO sessions (id,user_id,created_at,expires_at,ip,user_agent,workspace_id) VALUES (?,?,?,?,?,?,?)',
      sha256(sessionId), row.id, now(), new Date(Date.now() + SESSION_TTL_MS).toISOString(), ip || null, String(userAgent || '').slice(0, 200), workspaceId);
    return {ok: true, userId: row.id, user: {id: row.id, email: row.email}, role: this.roleOf(row.id, workspaceId), workspaceId, sessionId};
  }
  /** Resolve the cookie's session id to a live principal, or null. The
   * principal's `sessionId` is the stored handle (the hash), not the cookie. */
  session(cookieId) {
    if (!cookieId) return null;
    const sessionId = sha256(cookieId);
    const row = this.store.get(
      `SELECT s.id AS sid, s.expires_at, s.workspace_id, u.id, u.email, u.disabled_at
       FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=? AND s.revoked_at IS NULL`, sessionId);
    if (!row || Date.parse(row.expires_at) < Date.now()) return null;
    if (row.disabled_at) return null;
    // The role comes from the membership every time, so removing someone from
    // a workspace takes effect on their next request. A session whose workspace
    // is gone moves to one the account still belongs to; with none, it is over.
    let workspaceId = row.workspace_id, role = workspaceId && this.roleOf(row.id, workspaceId);
    if (!role) {
      workspaceId = this.homeWorkspace(row.id);
      if (!workspaceId) return null;
      role = this.roleOf(row.id, workspaceId);
      this.store.run('UPDATE sessions SET workspace_id=? WHERE id=?', workspaceId, row.sid);
    }
    return {userId: row.id, email: row.email, sessionId: row.sid, role, workspaceId};
  }
  /** The account's role in one workspace, or null when it is not a member. */
  roleOf(userId, workspaceId = DEFAULT_WORKSPACE) {
    return this.store.get('SELECT role FROM workspace_members WHERE user_id=? AND workspace_id=?', userId, workspaceId)?.role || null;
  }
  /** Where a new session starts: the first workspace if the account is in it. */
  homeWorkspace(userId) {
    if (this.roleOf(userId, DEFAULT_WORKSPACE)) return DEFAULT_WORKSPACE;
    return this.store.get('SELECT workspace_id FROM workspace_members WHERE user_id=? ORDER BY created_at LIMIT 1', userId)?.workspace_id || null;
  }
  workspaceIds() { return this.store.all('SELECT id FROM workspaces ORDER BY created_at').map(w => w.id); }
  /** The workspaces an account belongs to. Nobody can list the others. */
  listWorkspaces(userId) {
    return this.store.all(
      `SELECT w.id, w.name, m.role FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
       WHERE m.user_id=? ORDER BY w.created_at`, userId);
  }
  /** Point a session at another workspace the account belongs to. */
  switchWorkspace(actor, workspaceId) {
    const role = this.roleOf(actor.userId, String(workspaceId || ''));
    if (!role) refuse('Workspace not found.', 404);
    this.store.run('UPDATE sessions SET workspace_id=? WHERE id=?', workspaceId, actor.sessionId);
    return {id: workspaceId, role};
  }
  /** Only an owner of the first workspace runs the installation, so only they
   * can add workspaces. The creator becomes the new workspace's owner. */
  createWorkspace(actor, name) {
    if (this.roleOf(actor.userId, DEFAULT_WORKSPACE) !== 'owner') refuse('Only an owner of the first workspace can create workspaces.', 403);
    const label = workspaceName(name);
    if (!label) refuse('Give the workspace a name.', 400);
    if (this.store.get('SELECT count(*) AS n FROM workspaces').n >= MAX_WORKSPACES) refuse(`This installation is limited to ${MAX_WORKSPACES} workspaces.`, 409);
    const id = crypto.randomUUID();
    this.store.transaction(() => {
      this.store.run('INSERT INTO workspaces (id,name,created_at) VALUES (?,?,?)', id, label, now());
      this.store.run('INSERT INTO workspace_members (workspace_id,user_id,role,created_at) VALUES (?,?,?,?)', id, actor.userId, 'owner', now());
    });
    return {id, name: label, role: 'owner'};
  }
  renameWorkspace(actor, name) {
    const label = workspaceName(name);
    if (!label) refuse('Give the workspace a name.', 400);
    this.store.run('UPDATE workspaces SET name=? WHERE id=?', label, actor.workspaceId);
    return {id: actor.workspaceId, name: label};
  }
  /** Remove the workspace the actor is in. Its members keep their accounts. */
  deleteWorkspace(actor) {
    if (actor.workspaceId === DEFAULT_WORKSPACE) refuse('The first workspace cannot be deleted.', 409);
    this.store.transaction(() => {
      this.store.run('DELETE FROM workspace_members WHERE workspace_id=?', actor.workspaceId);
      this.store.run('DELETE FROM workspaces WHERE id=?', actor.workspaceId);
      // Sessions still pointing at the removed workspace are not dangling: the
      // next request resolves them to another workspace the account belongs to,
      // so they are deliberately left to self-heal rather than logging people out.
    });
    return {ok: true};
  }
  logout(cookieId) { if (cookieId) this.store.run('UPDATE sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL', now(), sha256(cookieId)); }
  listSessions(userId) {
    return this.store.all(
      `SELECT id, created_at, expires_at, ip, user_agent FROM sessions
       WHERE user_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC`,
      userId, new Date().toISOString()).map(r => ({id: r.id, createdAt: r.created_at, expiresAt: r.expires_at, ip: r.ip, userAgent: r.user_agent, current: false}));
  }
  revokeSession(userId, sessionId) {
    const row = this.store.get('SELECT user_id FROM sessions WHERE id=? AND revoked_at IS NULL', sessionId);
    if (!row) return false;
    if (row.user_id !== userId) throw Object.assign(new Error('That session belongs to another account.'), {status: 403});
    this.store.run('UPDATE sessions SET revoked_at=? WHERE id=?', now(), sessionId);
    return true;
  }
  revokeAll(userId, keepSessionId) {
    this.store.run('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL AND id<>?', now(), userId, keepSessionId || '');
  }
  /** Members of one workspace. Accounts outside it are not listed. */
  listUsers(workspaceId = DEFAULT_WORKSPACE) {
    return this.store.all(
      `SELECT u.id, u.email, u.disabled_at, u.created_at, m.role
       FROM users u JOIN workspace_members m ON m.user_id=u.id AND m.workspace_id=?
       ORDER BY u.created_at`, workspaceId)
      .map(u => ({id: u.id, email: u.email, role: u.role, disabled: Boolean(u.disabled_at), createdAt: u.created_at}));
  }
  /** `createUser`, with the new account's hash on the thread pool: inviting one member used to block the server for a
   * hash, and an admin doing it during traffic stalled everyone. Same checks in the same order. */
  async createUserAsync(actor, {email, password, role}) {
    if (rank(actor.role) < rank('admin')) throw Object.assign(new Error('Only admins can invite users.'), {status: 403});
    const mail = String(email || '').trim().toLowerCase();
    if (!validEmail(mail)) throw Object.assign(new Error('Enter a valid email address.'), {status: 400});
    const workspaceId = actor.workspaceId || DEFAULT_WORKSPACE;
    const wanted = String(role ?? '').trim().toLowerCase();
    if (wanted && !ROLES.includes(wanted)) throw Object.assign(new Error('Unknown role.'), {status: 400});
    const next = wanted || 'member';
    if (rank(next) >= rank(actor.role)) throw Object.assign(new Error('You cannot grant a role at or above your own.'), {status: 403});
    const existing = this.store.get('SELECT id FROM users WHERE email=?', mail);
    if (existing) {
      if (this.roleOf(existing.id, workspaceId)) throw Object.assign(new Error('That email already has an account in this workspace.'), {status: 409});
      this.store.run('INSERT INTO workspace_members (workspace_id,user_id,role,created_at) VALUES (?,?,?,?)', workspaceId, existing.id, next, now());
      return {id: existing.id, email: mail, role: next, existing: true};
    }
    if (String(password || '').length < 8) throw Object.assign(new Error('Password must be at least 8 characters.'), {status: 400});
    // Hash before allocating the id, so a failure leaves nothing half-written.
    const hash = await hashPasswordAsync(password);
    const id = crypto.randomUUID();
    this.store.transaction(() => {
      this.store.run('INSERT INTO users (id,email,password_hash,created_at,verified_at) VALUES (?,?,?,?,?)', id, mail, hash, now(), now());
      this.store.run('INSERT INTO workspace_members (workspace_id,user_id,role,created_at) VALUES (?,?,?,?)', workspaceId, id, next, now());
    });
    return {id, email: mail, role: next};
  }
  createUser(actor, {email, password, role}) {
    if (rank(actor.role) < rank('admin')) throw Object.assign(new Error('Only admins can invite users.'), {status: 403});
    const mail = String(email || '').trim().toLowerCase();
    if (!validEmail(mail)) throw Object.assign(new Error('Enter a valid email address.'), {status: 400});
    const workspaceId = actor.workspaceId || DEFAULT_WORKSPACE;
    // An unknown role used to be silently downgraded to member, so a typo
    // (`"owner "`, `"Admin"`) quietly created the wrong account.
    const wanted = String(role ?? '').trim().toLowerCase();
    if (wanted && !ROLES.includes(wanted)) throw Object.assign(new Error('Unknown role.'), {status: 400});
    const next = wanted || 'member';
    if (rank(next) >= rank(actor.role)) throw Object.assign(new Error('You cannot grant a role at or above your own.'), {status: 403});
    // An address that already has an account joins this workspace with the
    // password it has; the one typed here is not applied to it.
    const existing = this.store.get('SELECT id FROM users WHERE email=?', mail);
    if (existing) {
      if (this.roleOf(existing.id, workspaceId)) throw Object.assign(new Error('That email already has an account in this workspace.'), {status: 409});
      this.store.run('INSERT INTO workspace_members (workspace_id,user_id,role,created_at) VALUES (?,?,?,?)', workspaceId, existing.id, next, now());
      return {id: existing.id, email: mail, role: next, existing: true};
    }
    if (String(password || '').length < 8) throw Object.assign(new Error('Password must be at least 8 characters.'), {status: 400});
    const id = crypto.randomUUID();
    this.store.transaction(() => {
      this.store.run('INSERT INTO users (id,email,password_hash,created_at,verified_at) VALUES (?,?,?,?,?)', id, mail, hashPassword(password), now(), now());
      this.store.run('INSERT INTO workspace_members (workspace_id,user_id,role,created_at) VALUES (?,?,?,?)', workspaceId, id, next, now());
    });
    return {id, email: mail, role: next};
  }
  updateUser(actor, userId, body) {
    if (rank(actor.role) < rank('admin')) throw Object.assign(new Error('Only admins can change users.'), {status: 403});
    const workspaceId = actor.workspaceId || DEFAULT_WORKSPACE;
    const target = this.store.get('SELECT u.id, m.role FROM users u JOIN workspace_members m ON m.user_id=u.id WHERE u.id=? AND m.workspace_id=?', userId, workspaceId);
    if (!target) throw Object.assign(new Error('User not found.'), {status: 404});
    if (rank(target.role) >= rank(actor.role) && target.id !== actor.userId) throw Object.assign(new Error('You cannot change a user at or above your own role.'), {status: 403});
    // Every guard runs before the first write: a 409 that lands after the role
    // was already changed leaves the caller told "no" and the store changed.
    if (body.role !== undefined && !ROLES.includes(body.role)) throw Object.assign(new Error('Unknown role.'), {status: 400});
    // A peer or higher role is an escalation one person should not be able to
    // hand out, with one deliberate exception: an owner may make another member
    // of their own workspace an owner. Without that, "make someone else an
    // owner" (the remedy the last-owner guards below and in selfDeleteAccount
    // name) is not an action the API offers, and an owner of the first
    // workspace — which cannot be deleted — could only ever leave by removing
    // everybody else.
    const handingOver = actor.role === 'owner' && body.role === 'owner' && target.role !== 'owner';
    if (body.role !== undefined && rank(body.role) >= rank(actor.role) && !handingOver) throw Object.assign(new Error('You cannot grant a role at or above your own.'), {status: 403});
    // Demoting the only owner leaves a workspace nobody can administer: no one
    // could invite, remove or reconfigure anyone, and no later request could
    // put an owner back. Refuse it instead of allowing a one-way lockout.
    if (body.role !== undefined && target.role === 'owner' && body.role !== 'owner' && this.owners(workspaceId, userId) === 0) throw Object.assign(new Error('This is the last owner of this workspace. Make someone else an owner first.'), {status: 409});
    // Disabling locks the whole account, so one workspace's admin may not do it
    // to someone who also belongs to another workspace.
    if (body.disabled !== undefined && this.elsewhere(userId, workspaceId)) throw Object.assign(new Error('This account also belongs to another workspace. Remove it from this one instead.'), {status: 409});
    if (body.disabled === true && target.id === actor.userId) throw Object.assign(new Error('You cannot disable your own account.'), {status: 409});
    // A disabled owner cannot administer either, so this is the same lockout.
    if (body.disabled === true && target.role === 'owner' && this.owners(workspaceId, userId) === 0) throw Object.assign(new Error('This is the last owner of this workspace. Make someone else an owner first.'), {status: 409});
    if (body.role !== undefined) this.store.run('UPDATE workspace_members SET role=? WHERE user_id=? AND workspace_id=?', body.role, userId, workspaceId);
    if (body.disabled === true) {
      this.store.run('UPDATE users SET disabled_at=? WHERE id=?', now(), userId);
      this.store.run('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL', now(), userId);
    }
    if (body.disabled === false) this.store.run('UPDATE users SET disabled_at=NULL WHERE id=?', userId);
    return this.listUsers(workspaceId).find(u => u.id === userId);
  }
  /** True when the account is a member of a workspace other than this one. */
  elsewhere(userId, workspaceId) {
    return Boolean(this.store.get('SELECT 1 AS x FROM workspace_members WHERE user_id=? AND workspace_id<>? LIMIT 1', userId, workspaceId));
  }
  /** Owners of a workspace other than `excludeUserId`, so "is this the last
   * one?" is one query at the point of change instead of a read-then-write. */
  owners(workspaceId, excludeUserId = '') {
    const row = this.store.get("SELECT COUNT(*) AS n FROM workspace_members WHERE workspace_id=? AND role='owner' AND user_id<>?", workspaceId, excludeUserId);
    return Number(row?.n || 0);
  }
  /** Every guard `deleteUser` applies, and nothing else.
   *
   * A route that has other work to do first (deleting this workspace's own rows,
   * in a different database) asks this before its first write: a refusal that
   * lands after the write tells the caller "no" while the rows are already gone.
   * The guard and the deletion read the same rows, so the answer cannot drift. */
  assertCanRemoveUser(actor, userId) {
    if (rank(actor.role) < rank('admin')) throw Object.assign(new Error('Only admins can remove users.'), {status: 403});
    if (userId === actor.userId) throw Object.assign(new Error('Use account deletion to remove your own account.'), {status: 409});
    const workspaceId = actor.workspaceId || DEFAULT_WORKSPACE;
    // The email travels with the role: the caller has workspace-side rows to
    // clear (a paired device is keyed by `paired_by`), and it must not have to
    // ask the primary database a second question that could disagree.
    const target = this.store.get('SELECT m.role, u.email FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.user_id=? AND m.workspace_id=?', userId, workspaceId);
    if (!target) throw Object.assign(new Error('User not found.'), {status: 404});
    // This also covers the last owner: an owner can never remove an owner (this
    // line runs first), so the workspace keeps at least the one making the call.
    if (rank(target.role) >= rank(actor.role)) throw Object.assign(new Error('You cannot remove a user at or above your own role.'), {status: 403});
    return target;
  }
  deleteUser(actor, userId) {
    this.assertCanRemoveUser(actor, userId);
    const workspaceId = actor.workspaceId || DEFAULT_WORKSPACE;
    // Someone who belongs to another workspace only leaves this one. Their
    // account, and their sessions elsewhere, are not this admin's to remove.
    if (this.elsewhere(userId, workspaceId)) {
      this.store.run('DELETE FROM workspace_members WHERE user_id=? AND workspace_id=?', userId, workspaceId);
      return {ok: true, account: 'kept'};
    }
    this.store.transaction(() => {
      this.store.run('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL', now(), userId);
      this.store.run('DELETE FROM notification_prefs WHERE user_id=?', userId);
      this.store.run('DELETE FROM notifications WHERE user_id=?', userId);
      this.store.run('DELETE FROM workspace_members WHERE user_id=?', userId);
      this.store.run('DELETE FROM password_resets WHERE user_id=?', userId);
      this.store.run('DELETE FROM users WHERE id=?', userId);
    });
    return {ok: true};
  }
  /** Issue a single-use reset token. Returns null when the address is unknown
   * so the response cannot be used to enumerate accounts. */
  requestPasswordReset(email) {
    const mail = String(email || '').trim().toLowerCase();
    const user = this.store.get('SELECT id FROM users WHERE email=?', mail);
    if (!user) return null;
    const token = crypto.randomBytes(32).toString('base64url');
    // A stale token for the same user must not linger and remain valid after
    // a newer one was issued.
    this.store.run('DELETE FROM password_resets WHERE user_id=?', user.id);
    this.store.run('INSERT INTO password_resets (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)',
      sha256(token), user.id, new Date(Date.now() + RESET_TTL_MS).toISOString(), now());
    return token;
  }
  consumePasswordReset(token, newPassword) {
    const row = this.store.get('SELECT user_id, expires_at, used_at FROM password_resets WHERE token_hash=?', sha256(String(token || '')));
    if (!row || row.used_at) throw Object.assign(new Error('This reset link is not valid.'), {status: 400});
    if (Date.parse(row.expires_at) < Date.now()) throw Object.assign(new Error('This reset link has expired. Request a new one.'), {status: 400});
    if (String(newPassword || '').length < 8) throw Object.assign(new Error('Password must be at least 8 characters.'), {status: 400});
    this.store.transaction(() => {
      this.store.run('UPDATE users SET password_hash=? WHERE id=?', hashPassword(newPassword), row.user_id);
      this.store.run('UPDATE password_resets SET used_at=? WHERE token_hash=?', now(), sha256(String(token)));
      // Any session opened with the old password is no longer trustworthy.
      this.store.run('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL', now(), row.user_id);
    });
    return {ok: true};
  }
  /** `changePassword`, with both hashes on the thread pool: verifying the old password and hashing the new one were two
   * blocking hashes, so one password change stalled the server for ~220 ms. Same answers, same order of checks. */
  async changePasswordAsync(userId, currentPassword, newPassword, keepSessionId = null) {
    const row = this.store.get('SELECT password_hash FROM users WHERE id=?', userId);
    if (!row) throw Object.assign(new Error('Account not found.'), {status: 404});
    if (parseStored(row.password_hash) && !(await verifyPasswordAsync(currentPassword, row.password_hash))) throw Object.assign(new Error('Current password is incorrect.'), {status: 401});
    if (String(newPassword || '').length < 8) throw Object.assign(new Error('Password must be at least 8 characters.'), {status: 400});
    const hash = await hashPasswordAsync(newPassword);
    this.store.transaction(() => {
      this.store.run('UPDATE users SET password_hash=? WHERE id=?', hash, userId);
      this.store.run('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL AND id<>?', now(), userId, keepSessionId || '');
    });
    return {ok: true};
  }
  /** `consumePasswordReset`, with the new hash on the thread pool. */
  async consumePasswordResetAsync(token, newPassword) {
    const row = this.store.get('SELECT user_id, expires_at, used_at FROM password_resets WHERE token_hash=?', sha256(String(token || '')));
    if (!row || row.used_at) throw Object.assign(new Error('This reset link is not valid.'), {status: 400});
    if (Date.parse(row.expires_at) < Date.now()) throw Object.assign(new Error('This reset link has expired. Request a new one.'), {status: 400});
    if (String(newPassword || '').length < 8) throw Object.assign(new Error('Password must be at least 8 characters.'), {status: 400});
    const hash = await hashPasswordAsync(newPassword);
    this.store.transaction(() => {
      this.store.run('UPDATE users SET password_hash=? WHERE id=?', hash, row.user_id);
      this.store.run('UPDATE password_resets SET used_at=? WHERE token_hash=?', now(), sha256(String(token)));
      this.store.run('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL', now(), row.user_id);
    });
    return {ok: true};
  }
  /** Change the acting user's own password, invalidating other sessions. */
  changePassword(userId, currentPassword, newPassword, keepSessionId = null) {
    const row = this.store.get('SELECT password_hash FROM users WHERE id=?', userId);
    if (!row) throw Object.assign(new Error('Account not found.'), {status: 404});
    // An account with no password (an owner who signs in with Google, or one restored from a backup) sets its first
    // one without a current one.
    if (parseStored(row.password_hash) && !verifyPassword(currentPassword, row.password_hash)) throw Object.assign(new Error('Current password is incorrect.'), {status: 401});
    if (String(newPassword || '').length < 8) throw Object.assign(new Error('Password must be at least 8 characters.'), {status: 400});
    this.store.transaction(() => {
      this.store.run('UPDATE users SET password_hash=? WHERE id=?', hashPassword(newPassword), userId);
      // Sign out every other session but keep the one that made this change, so
      // the acting user is not logged out by their own password update.
      this.store.run('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL AND id<>?', now(), userId, keepSessionId || '');
    });
    return {ok: true};
  }
  /** Every guard `selfDeleteAccount` applies, and nothing else, so a route with
   * workspace-side rows to clear can refuse before it writes any of them. */
  assertCanDeleteAccount(userId, password) {
    const row = this.store.get('SELECT password_hash AS hash, email FROM users WHERE id=?', userId);
    if (!row || !verifyPassword(password, row.hash)) throw Object.assign(new Error('Password is incorrect.'), {status: 401});
    // Leaving a workspace with other people in it and no owner strands them:
    // nobody can invite, remove or reconfigure anyone afterwards. A workspace
    // where this is the only account is fine to walk away from — the install
    // returns to first-run setup.
    const stranded = this.store.get(`SELECT w.id FROM workspaces w
      JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=? AND m.role='owner'
      WHERE (SELECT COUNT(*) FROM workspace_members o WHERE o.workspace_id=w.id AND o.role='owner')<=1
        AND (SELECT COUNT(*) FROM workspace_members a WHERE a.workspace_id=w.id)>1 LIMIT 1`, userId);
    if (stranded) throw Object.assign(new Error('You are the last owner of a workspace that has other members. Make someone else an owner, or remove them, before deleting your account.'), {status: 409});
    return row;
  }
  /** Delete the acting account and everything only it could see. */
  selfDeleteAccount(userId, password) {
    this.assertCanDeleteAccount(userId, password);
    this.store.transaction(() => {
      this.store.run('UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL', now(), userId);
      this.store.run('DELETE FROM notification_prefs WHERE user_id=?', userId);
      this.store.run('DELETE FROM notifications WHERE user_id=?', userId);
      this.store.run('DELETE FROM password_resets WHERE user_id=?', userId);
      this.store.run('DELETE FROM workspace_members WHERE user_id=?', userId);
      this.store.run('DELETE FROM users WHERE id=?', userId);
    });
    return {ok: true};
  }
}

/** Cookie helper and the route guard used by the API. */
export const sessionCookie = (id, {secure = false, maxAge = SESSION_TTL_MS / 1000} = {}) =>
  `agent_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
export const clearCookie = () => 'agent_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0';
