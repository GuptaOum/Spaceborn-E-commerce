import { firebaseAuth, setRoleClaims } from '../auth.js';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/orm.js';
import { pool } from '../db/pool.js';
import { users } from '../db/schema.js';

const email = process.argv[2]?.trim().toLowerCase();
if (!email) {
  console.error('Usage: npm run grant-admin -- <email>');
  process.exit(1);
}

// 1. Check if user already exists in PostgreSQL
const rows = await db.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${email}`);

if (rows.length > 0 && rows[0]) {
  const uid = rows[0].id;
  await db.update(users).set({ role: 'admin' }).where(eq(users.id, uid));
  try {
    await setRoleClaims(uid, 'admin', null);
  } catch {}
  console.log(`Granted admin role to ${email} (uid: ${uid}) in database.`);
} else {
  // Pre-authorize the email in PostgreSQL so when they sign in, they become admin immediately
  const preauthId = `preauth-${Date.now()}`;
  await db
    .insert(users)
    .values({ id: preauthId, email, fullName: 'Admin Preauth', role: 'admin' })
    .onConflictDoUpdate({ target: users.id, set: { role: 'admin' } });
  try {
    const user = await firebaseAuth.getUserByEmail(email);
    if (user?.uid) {
      await db.update(users).set({ id: user.uid }).where(eq(users.id, preauthId));
      await setRoleClaims(user.uid, 'admin', null);
    }
  } catch {}
  console.log(`Pre-authorized ${email} as administrator in database.`);
}

console.log(`${email} is now an admin. Sign in or refresh to take effect.`);
await pool.end();
