import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const privateData = /PRIVATE-(?:RECALL|DRILL|DESKTOP|PROVIDER|ADAPTER)[A-Z-]*|SYNTHETIC-OTHER-ACCOUNT|合成测试，请回答简单的问题|合成服务出错|合成首轮|我这就给你打电话|(?<!\d)(?:20001|20002|20003)(?!\d)/u;

export function assertPrivateLog(label, content) {
    assert.ok(!privateData.test(content), `${label} contains a synthetic private marker or account`);
}

export function scanPrivateLogs(root, dir = root, insideLogs = false) {
    let scanned = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        // Runtime transcripts, model fixtures and raw state are intentionally held in the isolated data directory.
        if (entry.name === 'node_modules') continue;
        const file = join(dir, entry.name);
        if (entry.isDirectory()) scanned += scanPrivateLogs(root, file, insideLogs || /^logs?$/i.test(entry.name));
        else if (entry.isFile() && (insideLogs || /\.log(?:\.\d+)?$/i.test(entry.name))) {
            assertPrivateLog(`Persisted log ${file.slice(root.length + 1)}`, readFileSync(file, 'utf8'));
            scanned++;
        }
    }
    return scanned;
}
