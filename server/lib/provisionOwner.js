import bcrypt from 'bcryptjs';

// Only the server-side CLI calls this. No HTTP bootstrap credential or route.
export async function provisionOwner({ username, password, email }, store) {
  if (typeof username !== 'string' || !/^\w{3,32}$/.test(username.trim())) {
    throw new Error('Set a valid OWNER_USERNAME (3–32 letters, numbers or underscores)');
  }
  if (typeof password !== 'string' || !password.trim() || password.length < 12) {
    throw new Error('Owner password must have at least 12 characters');
  }
  const owner = username.trim().toLowerCase();
  if (await store.findByUsername(owner)) {
    throw new Error('Owner account already exists; use the authenticated account settings');
  }
  const user = await store.createUser({ username: owner, email: email?.trim() || null, passwordHash: await bcrypt.hash(password, 12) });
  await store.setAdmin(user.id, true);
  return { id: user.id, username: user.username };
}
