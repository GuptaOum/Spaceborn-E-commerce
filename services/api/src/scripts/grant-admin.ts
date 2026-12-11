import { eq, sql } from 'drizzle-orm';
import { db } from '../db/orm.js';
import { pool } from '../db/pool.js';
import { adminMembers, users } from '../db/schema.js';

// Adds an email to the admin team (admin_members), which is what grants admin access. Signing in
// with a verified address is still required. Use the admin panel's Team page once one admin exists.
const email = process.argv[2]?.trim().toLowerCase();
const owner = process.argv.includes('--owner');
if (!email) {
  console.error('Usage: npm run grant-admin -- <email> [--owner]');
  process.exit(1);
}

await db
  .insert(adminMembers)
  .values({ email, regions: null, isOwner: owner, addedBy: 'grant-admin script', note: 'added from the command line' })
  .onConflictDoUpdate({ target: adminMembers.email, set: { isOwner: sql`${adminMembers.isOwner} or excluded.is_owner` } });

// An existing account shows the role straight away; a new one gets it at first sign-in.
await db.update(users).set({ role: 'admin' }).where(eq(sql`lower(${users.email})`, email));

console.log(`${email} is on the admin team${owner ? ' as an owner' : ''}. Sign in with a verified email to use the admin panel.`);
await pool.end();
