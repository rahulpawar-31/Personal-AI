import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { getPool, dbFindByEmail } from './db.js';
import { createJsonFileUserStore } from './stores/userStore.js';
import { createPostgresAccessStore, createJsonAccessStore, InvalidInvite } from './stores/accessStore.js';
import { FIRST_TASKS } from '../../shared/firstTasks.mjs';
export { InvalidInvite };

const requestSchema = z.object({ email: z.string().trim().toLowerCase().max(254).email(), goal: z.enum(Object.keys(FIRST_TASKS)).default('email') }).strict();
const registrationSchema = z
  .object({
    token: z.string().regex(/^[a-f0-9]{64}$/),
    username: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^\w{3,32}$/),
    password: z
      .string()
      .min(8)
      .refine((value) => Boolean(value.trim())),
  })
  .strict();
const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');
export class AccessInputError extends Error {
  constructor(message = 'Check your email and selected task.') {
    super(message);
  }
}
function parse(schema, value, message) {
  const result = schema.safeParse(value);
  if (!result.success) throw new AccessInputError(message);
  return result.data;
}
export function createAccessService({ store, findByEmail, now = Date.now, owner = () => process.env.OWNER_USERNAME } = {}) {
  return {
    async request(input) {
      const data = parse(requestSchema, input);
      if (await findByEmail(data.email)) return;
      await store.request({ ...data, id: crypto.randomUUID(), createdAt: new Date(now()).toISOString() });
    },
    list: () => store.list(),
    async invite(input, createdBy) {
      const data = parse(requestSchema, input);
      if (await findByEmail(data.email)) throw new AccessInputError('This email already has an account. They can sign in.');
      const token = crypto.randomBytes(32).toString('hex');
      const row = {
        ...data,
        id: crypto.randomUUID(),
        hash: hash(token),
        createdBy,
        createdAt: new Date(now()).toISOString(),
        expiresAt: new Date(now() + 7 * 86400000).toISOString(),
      };
      try {
        await store.create(row);
      } catch (error) {
        if (error.code === 'ACCOUNT_EXISTS') throw new AccessInputError('This email already has an account. They can sign in.');
        throw error;
      }
      return { id: row.id, token, email: row.email, goal: row.goal, expiresAt: row.expiresAt };
    },
    async inspect(token) {
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new InvalidInvite();
      const row = await store.inspect(hash(token), now());
      if (!row) throw new InvalidInvite();
      const [name, domain] = row.email.split('@');
      return { emailHint: `${name[0]}***@${domain}`, goal: row.goal, expiresAt: row.expiresAt };
    },
    async redeem(input) {
      const data = parse(registrationSchema, input, 'Use a valid invite, a 3–32 character username and a password of at least 8 characters.');
      if (Buffer.byteLength(data.password, 'utf8') > 72) throw new AccessInputError('That password is too long. Try a shorter passphrase.');
      if (!(await store.inspect(hash(data.token), now()))) throw new InvalidInvite();
      if (data.username === owner()?.trim().toLowerCase()) throw new AccessInputError('That username is reserved. Choose another.');
      const passwordHash = await bcrypt.hash(data.password, 12);
      return store.redeem(hash(data.token), { username: data.username, passwordHash }, now());
    },
    revoke: (id) => store.revoke(id, now()),
    dismiss: (id) => store.dismiss(id),
  };
}
const accessFile = fileURLToPath(new URL('../access.json', import.meta.url));
const usersFile = fileURLToPath(new URL('../users.json', import.meta.url));
const local = createJsonAccessStore(accessFile, createJsonFileUserStore(usersFile));
const current = () => (getPool() ? createPostgresAccessStore(getPool()) : local);
const store = Object.fromEntries(
  ['request', 'list', 'create', 'inspect', 'redeem', 'revoke', 'dismiss'].map((method) => [method, (...args) => current()[method](...args)])
);
export default createAccessService({ store, findByEmail: dbFindByEmail });
