import { Router } from 'express';
import { migrate, transaction } from '../db.js';
import { generateKey, hashKey, previewOf } from '../keys.js';
import { makeJwtIdentityResolver } from '../identity.js';
import { errBody } from '../auth.js';

const fail = (res, status, code, message) => res.status(status).json(errBody(code, code, message));

export function accountRouter(deps = {}) {
  const r = Router();
  r.post('/bootstrap', async (req, res, next) => {
    try {
      const header = deps.config?.identityHeader ?? 'x-identity-token';
      const token = req.headers[String(header).toLowerCase()];
      if (!token || req.headers.authorization) return fail(res, 401, 'invalid_identity', 'verified identity wajib ada');
      let resolver = deps.resolveRegisteredIdentity;
      if (typeof resolver !== 'function') {
        if (!deps.config?.identitySecret) return fail(res, 401, 'invalid_identity', 'identity adapter tidak tersedia');
        resolver = makeJwtIdentityResolver({
          secret: deps.config.identitySecret,
          audience: deps.config.identityAudience ?? 'authenticated',
          issuer: deps.config.identityIssuer ?? null,
        });
      }
      const identity = resolver(token);
      if (identity?.invalid || !identity) return fail(res, 401, 'invalid_identity', 'identity tidak valid');
      if (identity.registered === false) return fail(res, 403, 'not_registered', 'identity belum terdaftar');
      const issuer = String(identity.issuer ?? '');
      const subject = String(identity.external_subject ?? '');
      if (!issuer || !subject || identity.verified === false) return fail(res, 401, 'invalid_identity', 'identity tidak valid');
      await migrate(deps.db);
      let quotaDefault = 10;
      try {
        const s = await deps.db.prepare("SELECT value FROM settings WHERE key='user_key_quota_usd'").get();
        if (s && Number.isFinite(Number(s.value)) && Number(s.value) > 0) quotaDefault = Number(s.value);
      } catch { /* tabel settings belum ada -> default */ }
      const raw = generateKey(deps.config?.hmacSecret).raw;
      const out = await transaction(deps.db, async (db) => {
        await db.prepare(`INSERT INTO accounts(issuer,external_subject,email,display_name) VALUES(?,?,?,?)
          ON CONFLICT(issuer,external_subject) DO UPDATE SET updated_at=unixepoch()`)
          .run(issuer, subject, identity.email ?? null, identity.display_name ?? null);
        const account = await db.prepare('SELECT * FROM accounts WHERE issuer=? AND external_subject=?').get(issuer, subject);
        let mapping = await db.prepare("SELECT ak.*, k.* FROM account_keys ak JOIN api_keys k ON k.id=ak.api_key_id WHERE ak.account_id=? AND ak.kind='user' AND k.status='active'").get(account.id);
        let created = false;
        if (!mapping) {
          const info = await db.prepare(`INSERT INTO api_keys(name,key_hash,key_preview,quota_usd,remain_usd,models,status,kind,scope)
            VALUES(?,?,?,?,?,'*','active','user','user')`).run(`user:${subject}`, hashKey(raw, deps.config?.hmacSecret), previewOf(raw), quotaDefault, quotaDefault);
          const id = Number(info.lastInsertRowid ?? (await db.prepare('SELECT COUNT(*) AS n FROM api_keys').get()).n);
          await db.prepare("INSERT INTO account_keys(account_id,api_key_id,kind,scope) VALUES(?,?, 'user','user')").run(account.id, id);
          mapping = await db.prepare('SELECT ak.*, k.* FROM account_keys ak JOIN api_keys k ON k.id=ak.api_key_id WHERE k.id=?').get(id);
          created = true;
        }
        return { account, mapping, created };
      });
      res.json({ account: { id: out.account.id, external_subject: out.account.external_subject, created_at: out.account.created_at }, user_key: { id: out.mapping.api_key_id, key: out.created ? raw : null, key_preview: out.mapping.key_preview, kind: 'user', scope: 'user' }, ...(out.created ? {} : { created: false }) });
    } catch (err) { next(err); }
  });
  return r;
}
export default accountRouter;