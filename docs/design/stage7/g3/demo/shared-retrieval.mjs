// 演示层：跨身份只读检索接入层。
// 直接读取各身份 Authority 的记录做权限判定，不经过 g3 的 A→B 批次传输；
// 默认互不可见，只有对端身份存在 active、已签名、范围精确匹配的授权时才可见。
// 缓存条目带治理令牌（授权/撤回/身份版本），撤销或变更后下次检索自动失效。

export class SharedRetrieval {
  constructor({ stores }) {
    this.stores = stores; // owner -> WorkerProc(authority)
    this.cache = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  async #list(owner) {
    const r = await this.stores[owner].send({ cmd: 'list' });
    if (!r.ok) throw new Error(`list failed for ${owner}: ${JSON.stringify(r)}`);
    return r.records;
  }

  async #token() {
    const parts = [];
    for (const owner of Object.keys(this.stores).sort()) {
      const recs = await this.#list(owner);
      for (const r of recs) {
        if (r.kind === 'authorization') parts.push(`${owner}|authorization|${r.id}|rev${r.rev}|${r.payload?.state}|ge${r.payload?.grant_epoch}`);
        else if (r.kind === 'retraction') parts.push(`${owner}|retraction|${r.id}|rev${r.rev}`);
        else if (r.kind === 'identity') parts.push(`${owner}|identity|${r.id}|rev${r.rev}|ae${r.payload?.auth_epoch ?? 0}`);
      }
    }
    return parts.join(';');
  }

  async retrieve(requester, kind, id) {
    const token = await this.#token();
    const cacheKey = `${requester}|${kind}|${id}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.token === token) {
      this.hits += 1;
      return cached.result;
    }
    this.misses += 1;
    const result = [];
    for (const owner of Object.keys(this.stores).sort()) {
      const recs = await this.#list(owner);
      const rec = recs.find((r) => r.kind === kind && r.id === id);
      if (owner === requester) {
        if (rec) result.push({ owner, kind, id, record: rec, via: 'own' });
        continue;
      }
      if (!rec) continue;
      const grant = recs.find((r) => r.kind === 'authorization'
        && r.payload?.grantee === requester
        && r.payload?.state === 'active'
        && Array.isArray(r.payload?.scope)
        && r.payload.scope.includes(`${kind}:${id}`));
      if (!grant) continue;
      if (grant.payload.expires_at && Date.now() > Date.parse(grant.payload.expires_at)) continue;
      const v = await this.stores[owner].send({ cmd: 'verify_grant', grant_id: grant.id });
      if (!v.ok) continue;
      result.push({ owner, kind, id, record: rec, via: 'grant', grant_id: grant.id });
    }
    this.cache.set(cacheKey, { token, result });
    return result;
  }
}
