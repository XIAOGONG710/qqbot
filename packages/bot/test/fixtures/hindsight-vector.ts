import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

export const vectorQuery = '布景开拍前要把曝光固定好，我是不是说过该拿什么当参考？';
export const vectorMemories = [
    '做室内录像时先用中性灰卡确定亮度基准，再用手动模式锁住参数。',
    '买布景时摊主说布料长期曝光会褪色，应该把备用幕布收进柜子。',
    '午饭买的青菜放在冰箱的下层抽屉里。',
];
export const vectorModel = {
    baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash',
    temperature: 0, timeoutMs: 2500, maxTokens: 120,
    extraBody: { thinking: { type: 'disabled' } },
};

export async function seedVectorBank(base: string, bank: string) {
    const url = new URL(base);
    assert.equal(url.protocol, 'http:');
    assert.equal(url.hostname, '127.0.0.1');
    assert.ok(url.port && !['8888', '8899', '5432', '5433'].includes(url.port), '必须使用隔离端口');
    const path = `${url.origin}/v1/default/banks/${encodeURIComponent(bank)}`;
    const call = async (suffix: string, method: string, data?: unknown) => {
        const response = await fetch(path + suffix, {
            method, ...(data ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {}),
            signal: AbortSignal.timeout(30_000),
        });
        assert.equal(response.ok, true, `${method} ${suffix} ${response.status} ${response.ok ? '' : await response.text()}`);
        return response.json();
    };
    await call('', 'PUT', {});
    const { config } = await call('/config', 'GET') as { config: Record<string, unknown> };
    for (const key of ['enable_text_search', 'enable_temporal_retrieval', 'enable_graph_retrieval']) assert.equal(config[key], false, key);
    assert.equal(config.retain_extraction_mode, 'chunks');
    await call('/memories', 'POST', { async: false, items: vectorMemories.map((content, index) => ({ content, document_id: `fixture-${index}`, tags: ['qq-private'] })) });
    const result = await call('/memories/recall', 'POST', { query: vectorQuery, budget: 'mid', max_tokens: 1000, trace: true }) as {
        results: Array<{ text: string }>;
        trace: { retrieval_results: Array<{ method_name: string; results: Array<{ text: string; score: number }> }> };
    };
    const texts = result.results.map(item => item.text);
    assert.ok(texts.some(text => text.includes('中性灰卡')), '纯向量候选应找回同义改写的记录');
    assert.ok(texts.some(text => text.includes('布料长期曝光')), '相似无关的干扰项须真实进入候选');
    const retrieval = result.trace.retrieval_results;
    const semantic = retrieval.filter(arm => arm.method_name === 'semantic').flatMap(arm => arm.results);
    const hit = semantic.find(row => row.text.includes('中性灰卡'));
    assert.ok(hit && hit.score > 0, '改写应有可核对的向量相似度');
    assert.ok(retrieval.every(arm => arm.method_name === 'semantic' || !arm.results.length));
    console.log(JSON.stringify({ bank, vectorCandidates: texts, semanticScore: hit.score }));
}

export async function stalledHindsight(base: string, scope: { after: (fn: () => void) => void }) {
    let calls = 0;
    const server = createServer((request, response) => {
        if (request.url?.endsWith('/memories/recall')) {
            calls++;
            request.resume();
            return;
        }
        response.writeHead(307, { Location: new URL(request.url ?? '/', base).href }).end();
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    scope.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return { base: `http://127.0.0.1:${address.port}`, get calls() { return calls; } };
}
