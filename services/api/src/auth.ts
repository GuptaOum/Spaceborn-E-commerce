import type { NextFunction, Request, Response } from 'express';
import { cert, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { config } from './config.js';
import { eq, sql } from 'drizzle-orm';
import { ormFor } from './db/orm.js';
import { pool, type Db } from './db/pool.js';
import { adminMembers, stores, users } from './db/schema.js';
import { forbidden, HttpError, unauthorized } from './errors.js';
import { cityKey } from './lib/city.js';
import { logger } from './logger.js';

export type Role = 'customer' | 'vendor' | 'admin';

export interface AuthUser {
  uid: string;
  email: string | null;
  name: string | null;
  role: Role;
  storeId: string | null;
  /** False until the identity provider has confirmed the address. Admin access requires this. */
  emailVerified: boolean;
}

/** Which cities an admin may act on. `regions` are lower-cased store cities; null means all of them. */
export interface AdminScope {
  email: string;
  regions: string[] | null;
  isOwner: boolean;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      admin?: AdminScope;
    }
  }
}

function initFirebase(): App {
  const existing = getApps()[0];
  if (existing) return existing;
  if (config.FIREBASE_SERVICE_ACCOUNT_JSON) {
    return initializeApp({ credential: cert(JSON.parse(config.FIREBASE_SERVICE_ACCOUNT_JSON)) });
  }
  logger.warn('FIREBASE_SERVICE_ACCOUNT_JSON not set: token verification works, session cookies and role changes will fail');
  return initializeApp({ projectId: config.FIREBASE_PROJECT_ID });
}

export const firebaseAuth: Auth = getAuth(initFirebase());

const ROLES: Role[] = ['customer', 'vendor', 'admin'];
const toRole = (value: unknown): Role => (ROLES.includes(value as Role) ? (value as Role) : 'customer');
// Break-glass owners from environment configuration.
export const DEFAULT_ADMIN_EMAILS = new Set<string>(config.ADMIN_EMAILS);

export const normalizeEmail = (email: string | null | undefined) => (email ?? '').trim().toLowerCase();

/**
 * Admin access is decided by the admin_members table, never by a token claim, so adding or
 * removing a teammate takes effect on their next request.
 */
export async function loadAdminScope(email: string | null | undefined, db: Db = pool): Promise<AdminScope | null> {
  const lower = normalizeEmail(email);
  if (!lower) return null;
  const [member] = await ormFor(db)
    .select({ regions: adminMembers.regions, isOwner: adminMembers.isOwner })
    .from(adminMembers)
    .where(eq(adminMembers.email, lower));
  const breakGlass = DEFAULT_ADMIN_EMAILS.has(lower);
  if (member) return { email: lower, regions: member.regions, isOwner: member.isOwner || breakGlass };
  if (breakGlass) return { email: lower, regions: null, isOwner: true };
  return null;
}

const knownUsers = new Map<string, number>();
const USER_SYNC_TTL_MS = 10 * 60 * 1000;

async function syncUser(user: AuthUser) {
  const seenAt = knownUsers.get(user.uid);
  if (seenAt && Date.now() - seenAt < USER_SYNC_TTL_MS) return;

  // 'admin' is only ever persisted for team members with a verified email. A forged claim, a stale
  // row, or an unverified signup of an invited address is downgraded.
  const isAdmin = user.emailVerified && (await loadAdminScope(user.email)) !== null;
  const effectiveRole: Role = isAdmin ? 'admin' : user.role === 'admin' ? 'customer' : user.role;

  await ormFor(pool)
    .insert(users)
    .values({ id: user.uid, email: user.email, emailVerified: user.emailVerified && Boolean(user.email), fullName: user.name, role: effectiveRole })
    .onConflictDoUpdate({
      target: users.id,
      set: {
        email: sql`coalesce(excluded.email, ${users.email})`,
        // Follows the token: a changed, not yet verified address stops receiving mail until verified.
        emailVerified: sql`case when excluded.email is null then ${users.emailVerified} else excluded.email_verified end`,
        fullName: sql`coalesce(${users.fullName}, excluded.full_name)`,
        // The token-time role was read before this request; an approval saved since then must win.
        // Only the admin flag, decided from admin_members just now, changes the stored role here.
        role: sql`case when excluded.role = 'admin' then 'admin'::user_role
                       when ${users.role} = 'admin' then excluded.role
                       else ${users.role} end`,
      },
    });

  user.role = effectiveRole;
  knownUsers.set(user.uid, Date.now());
}

export function forgetUser(uid: string) {
  knownUsers.delete(uid);
}

async function resolveUser(header: string | undefined): Promise<AuthUser | null> {
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  if (!value) return null;

  if (scheme === 'Dev' && config.AUTH_DEV_BYPASS && !config.isProd) {
    const [uid, role, storeId] = value.split(':');
    if (!uid) return null;
    return { uid, email: `${uid}@dev.local`, name: uid, role: toRole(role), storeId: storeId || null, emailVerified: true };
  }
  if (scheme !== 'Bearer') return null;

  // checkRevoked: a signed-out or disabled account stops working now, not when its token expires.
  // Only this call means a bad sign-in; a failed database lookup below is a server error.
  const token = await firebaseAuth.verifyIdToken(value, true).catch(() => {
    throw new HttpError(401, 'invalid_token', 'Your session has expired. Please sign in again.');
  });
  const emailLower = normalizeEmail(token.email);
  const emailVerified = token.email_verified === true;

  let role = toRole(token.role);
  if (emailVerified && (await loadAdminScope(emailLower))) {
    role = 'admin';
  } else {
    const [dbUser] = await ormFor(pool).select({ role: users.role }).from(users).where(eq(users.id, token.uid)).limit(1);
    const dbRole = dbUser?.role ? toRole(dbUser.role) : null;
    // A stale users.role = 'admin' (member removed) never grants access.
    if (dbRole && dbRole !== 'admin') role = dbRole;
    else if (role === 'admin') role = 'customer';
  }

  const [store] = await ormFor(pool).select({ id: stores.id }).from(stores).where(eq(stores.ownerId, token.uid)).limit(1);
  // Store authority comes from the database only; a storeId claim in the token is never trusted.
  const storeId = store?.id ?? null;

  return {
    uid: token.uid,
    email: token.email ?? null,
    name: (token.name as string | undefined) ?? null,
    role,
    storeId,
    emailVerified,
  };
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const user = await resolveUser(req.headers.authorization);
  if (!user) throw unauthorized();
  await syncUser(user);
  req.user = user;
  next();
}

export async function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    if (req.headers.authorization) {
      const user = await resolveUser(req.headers.authorization);
      if (user) {
        await syncUser(user);
        req.user = user;
      }
    }
  } catch (err) {
    // An invalid or expired token continues as a guest; a database failure must not turn a customer into one.
    if (!(err instanceof HttpError && err.status === 401)) throw err;
  }
  next();
}

// Token claims live for up to an hour; membership is read on every request so removal is immediate.
export async function requireAdmin(req: Request, _res: Response, next: NextFunction) {
  const user = currentUser(req);
  if (!user.emailVerified) throw forbidden('Verify your email address before using the admin panel');
  const scope = await loadAdminScope(user.email);
  if (!scope) throw forbidden();
  user.role = 'admin';
  req.admin = scope;
  next();
}

/** Team management: only owners. */
export function requireOwner(req: Request, _res: Response, next: NextFunction) {
  if (!adminScope(req).isOwner) throw forbidden('Only an owner can manage the admin team');
  next();
}

/** Company-wide data (master catalog, audit log): admins without a regional restriction. */
export function requireGlobalAdmin(req: Request, _res: Response, next: NextFunction) {
  if (adminScope(req).regions !== null) throw forbidden('This action needs an admin with access to all regions');
  next();
}

export function currentUser(req: Request): AuthUser {
  if (!req.user) throw unauthorized();
  return req.user;
}

export function adminScope(req: Request): AdminScope {
  if (!req.admin) throw forbidden();
  return req.admin;
}

/** SQL parameter for `($n::text[] is null or sb_city_key(city) = any($n))`. */
export const scopeCities = (scope: AdminScope): string[] | null => scope.regions && scope.regions.map(cityKey);

export const inScope = (scope: AdminScope, city: string | null | undefined) =>
  scope.regions === null || (!!city && scope.regions.map(cityKey).includes(cityKey(city)));

export async function setRoleClaims(uid: string, role: Role, storeId: string | null, db: Db = pool) {
  await ormFor(db).update(users).set({ role }).where(eq(users.id, uid));
  if (!config.AUTH_DEV_BYPASS && config.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      await firebaseAuth.setCustomUserClaims(uid, storeId ? { role, storeId } : { role });
    } catch (err) {
      logger.warn({ err, uid, role }, 'Could not set Firebase custom claims, relying on database role');
    }
  }
  forgetUser(uid);
}

export async function revokeSessions(uid: string) {
  if (!config.AUTH_DEV_BYPASS && config.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      await firebaseAuth.revokeRefreshTokens(uid);
    } catch {}
  }
}
