import fs from 'node:fs';
import path from 'node:path';

// Persistence is the encrypted integrations service. Plaintext exists only in
// memory; old files are read once and removed only after durable persistence.
export function createGoogleTokenStore({ persistence, tokensDir, legacyFile }) {
  const cache = new Map();
  const generations = new Map();
  const queues = new Map();
  const key = id => {
    if (!/^[1-9]\d*$/.test(String(id))) throw new Error('Invalid Google account id');
    return String(id);
  };
  const generation = id => generations.get(key(id)) ?? 0;
  function serial(id, fn) {
    const previous = queues.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    queues.set(id, next);
    return next.finally(() => { if (queues.get(id) === next) queues.delete(id); });
  }
  function legacy(id) {
    const file = path.join(tokensDir, `${id}.json`);
    if (fs.existsSync(tokensDir)) fs.chmodSync(tokensDir, 0o700);
    if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
    let single;
    if (fs.existsSync(legacyFile)) {
      fs.chmodSync(legacyFile, 0o600);
      try { single = JSON.parse(fs.readFileSync(legacyFile, 'utf8')); }
      catch { /* an unrelated corrupt legacy file cannot hide encrypted tokens */ }
    }
    const ownsSingle = String(single?.connectedUserId) === id;
    return {
      read: () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : ownsSingle ? Object.fromEntries(Object.entries(single).filter(([k]) => k !== 'connectedUserId')) : null,
      remove() {
        if (fs.existsSync(file)) fs.unlinkSync(file);
        if (ownsSingle && fs.existsSync(legacyFile)) fs.unlinkSync(legacyFile);
      },
    };
  }
  async function load(id) {
    if (cache.has(id)) return cache.get(id);
    const stored = await persistence.get(id);
    if (stored) {
      const tokens = JSON.parse(stored);
      cache.set(id, tokens);
      legacy(id).remove();
      return tokens;
    }
    const old = legacy(id);
    const tokens = old.read();
    if (tokens) {
      await persistence.set(id, JSON.stringify(tokens));
      cache.set(id, tokens);
      old.remove();
    }
    return tokens;
  }
  return {
    generation,
    peek: id => cache.get(key(id)) ?? null,
    get(id) { id = key(id); return serial(id, () => load(id)); },
    save(id, tokens, { merge = false, expectedGeneration } = {}) {
      id = key(id);
      // Reconnecting replaces a grant too: clients holding the previous grant
      // must not overwrite it when their auto-refresh completes later.
      if (!merge && expectedGeneration === undefined) generations.set(id, generation(id) + 1);
      return serial(id, async () => {
        if (expectedGeneration !== undefined && generation(id) !== expectedGeneration) return;
        const next = merge ? { ...await load(id), ...tokens } : { ...tokens };
        await persistence.set(id, JSON.stringify(next));
        cache.set(id, next);
        legacy(id).remove();
        return next;
      });
    },
    disconnect(id) {
      id = key(id);
      generations.set(id, generation(id) + 1);
      cache.delete(id);
      return serial(id, async () => {
        await persistence.delete(id);
        cache.delete(id);
        legacy(id).remove();
      });
    },
    async restore() {
      const ids = new Set((await persistence.listIds()).map(String));
      if (fs.existsSync(tokensDir)) {
        fs.chmodSync(tokensDir, 0o700);
        for (const name of fs.readdirSync(tokensDir)) if (/^[1-9]\d*\.json$/.test(name)) ids.add(name.slice(0, -5));
      }
      if (fs.existsSync(legacyFile)) {
        fs.chmodSync(legacyFile, 0o600);
        try {
          const old = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
          if (old.connectedUserId) ids.add(String(old.connectedUserId));
        } catch { console.warn('[auth] An old Google credential file is unreadable; reconnect Google if needed'); }
      }
      for (const id of ids) {
        try { await this.get(id); }
        catch { console.warn('[auth] A Google credential could not be restored; reconnect Google if needed'); }
      }
    },
    isConnected(id) {
      const tokens = cache.get(key(id));
      if (typeof tokens?.scope === 'string' && !/googleapis.com\/auth\/(gmail\.|calendar\.)/.test(tokens.scope)) return false;
      return Boolean(tokens?.refresh_token || (tokens?.access_token && tokens.expiry_date > Date.now()));
    },
    connectedIds() { return [...cache.keys()].filter(id => this.isConnected(id)); },
  };
}
