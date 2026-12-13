// Offline characterization of the reviewed design fixtures, never a production test.
// Read a fixed commit even if main has moved. No checkout, network, keys or writes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const commit = 'e0ec2a58d655da9e48aecc05d99534e9ddebe224';
const dir = 'docs/design/stage7/';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const names = git('ls-tree', '-r', '--name-only', commit, '--', dir)
  .trimEnd().split('\n').map(p => p.slice(dir.length));
const docs = new Map();
const read = name => {
  assert(names.includes(name), 'File outside review: ' + name);
  if (!docs.has(name)) docs.set(name, git('show', commit + ':' + dir + name));
  return docs.get(name);
};
const show = (id, value) => console.log(id, JSON.stringify(value));
const schemaPath = 'schemas/records.schema.json';
const schema = JSON.parse(read(schemaPath));
const defs = schema.definitions;
const examplePath = 'schemas/examples/records.jsonl';
const examples = read(examplePath).trim().split('\n').map(line => JSON.parse(line));
const example = kind => structuredClone(examples.find(r => r.kind === kind));
const negatives = names.filter(p => p.startsWith('schemas/negatives/') && p.endsWith('.json'));
const copy = (kind, edits) => ({ ...example(kind), ...edits });
const sha = text => 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex');
const schemaKinds = schema.oneOf.map(r => r.$ref.split('/').at(-1));
assert.equal(new Set(schemaKinds).size, schemaKinds.length);
show('base', { commit, node: process.version, schemaKinds: schemaKinds.length });

// Run the reviewed CLI scripts on in-memory files. Only replace their ESM
// imports and file location. The checking logic, errors and exit codes are theirs.
// Run the original CLIs separately as the independent parity check in the report.
function cli(name, edits = {}) {
  const opened = new Set();
  const written = new Map();
  const lines = [];
  const join = path.posix.join;
  const readFileSync = file => {
    opened.add(file);
    return Object.hasOwn(edits, file) ? edits[file] : read(file);
  };
  const readdirSync = folder => names.filter(p => path.posix.dirname(p) === folder)
    .map(p => path.posix.basename(p));
  const writeFileSync = (file, contents) => {
    assert.equal(file, examplePath);
    written.set(file, contents);
  };
  const stop = {};
  let code = 0;
  const source = read('schemas/' + name + '.mjs')
    .replace(/^import [^\n]*;$/gm, '')
    .replaceAll('import.meta.url', JSON.stringify('schemas/' + name + '.mjs'));
  try {
    runInNewContext(source, {
      fs: { readFileSync }, readFileSync, readdirSync, writeFileSync, path: path.posix, join,
      dirname: path.posix.dirname, fileURLToPath: file => file,
      console: { log: (...words) => lines.push(words.join(' ')) },
      process: { exit: n => { code = n; throw stop; } },
    }, { timeout: 5000 });
  } catch (error) {
    if (error !== stop) throw error;
  }
  return { code, lines, opened: [...opened].sort(), written };
}

function validator() {
  for (const base of [root, process.env.AJV_PATH, path.join(root, '.tmp/proto/client')].filter(Boolean)) {
    try {
      const req = createRequire(path.resolve(base, 'package.json'));
      const version = req('ajv/package.json').version;
      if (!version.startsWith('8.')) continue;
      const Ajv = req('ajv');
      const engine = new Ajv({ allErrors: true, strict: false });
      req('ajv-formats')(engine);
      return { engine, version, formats: req('ajv-formats/package.json').version };
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
  }
  throw new Error('Requires a local Ajv 8 and ajv-formats. Set AJV_PATH to their node_modules folder.');
}

const { engine, version, formats } = validator();
const accept = engine.compile(schema);
const builtIn = cli('validate');
const consistency = cli('consistency-check');
assert.equal(builtIn.code, 0);
assert.equal(consistency.code, 0);
assert(examples.every(row => accept(row)));
assert(negatives.every(file => !accept(JSON.parse(read(file)))));
show('controls', {
  ajv: version, formats, examples: examples.length, negatives: negatives.length,
  validator: builtIn.lines.filter(s => /^(records|negatives)=/.test(s.trim())).map(s => s.trim()),
  checker: consistency.lines, opened: consistency.opened,
});
const generated = cli('make-examples').written.get(examplePath).trim().split('\n').map(x => JSON.parse(x));
const offTarget = {};
for (const file of negatives) {
  const row = JSON.parse(read(file));
  if (row.kind === 'identity' && !Object.hasOwn(row, 'auth_epoch') && row.display_name) {
    const fixed = { ...row };
    for (const oldKey of ['foo', 'model_id', 'session_id']) delete fixed[oldKey];
    offTarget[path.basename(file)] = { removeIntendedDefect: accept(fixed),
      alsoFixEpoch: accept({ ...fixed, auth_epoch: 1 }) };
  }
  if (file.endsWith('bad-timestamp.json')) {
    const fixed = { ...row, created_at: example('authorization').created_at };
    const { epoch, ...clean } = fixed;
    offTarget[path.basename(file)] = { removeIntendedDefect: accept(fixed),
      alsoFixEpoch: accept({ ...clean, grant_epoch: epoch }) };
  }
}
show('generator', { count: generated.length, invalid: generated.filter(r => !accept(r)).map(r => r.kind),
  missing: schemaKinds.filter(k => !generated.some(r => r.kind === k)), negativeControls: offTarget });

// All 15 complete examples from section 3. Exclude the section 2 envelope fragment.
const dm = read('data-model.md');
const snippets = [...dm.matchAll(/^`{3}json\r?\n([\s\S]*?)\r?\n`{3}/gm)]
  .filter(m => m.index > dm.indexOf('### 3.1 '));
const normalized = snippets.map(m => JSON.parse(m[1].replace(/sha256:[0-9a-f]+…/g, sha('placeholder'))));
assert.deepEqual(normalized.map(r => r.kind).sort(), [...schemaKinds].sort());
const wire = normalized.find(r => r.kind === 'sync_message');
show('doc-examples', {
  count: snippets.length,
  rejectedVerbatim: snippets.map(m => JSON.parse(m[1])).filter(r => !accept(r)).map(r => r.kind),
  rejectedAfterDigestExpansion: normalized.filter(r => !accept(r)).map(r => r.kind),
});
const syncValidator = engine.compile({ ...defs.sync_message, definitions: defs });
syncValidator(wire);
show('sync-fields', syncValidator.errors?.map(e =>
  e.params.additionalProperty || e.params.missingProperty || e.instancePath + ' needs ' + e.params.type));
const firstEvent = example('raw_event');
const claim = example('claim');
const revision = example('revision');
const task = example('task');
const action = example('external_action');
const stateRevision = copy('revision', { op: 'state', patch: {
  from: 'active', to: 'disputed', at: revision.created_at, by: 'fixture',
} });
show('ledger', {
  op: defs.revision.properties.op.enum,
  updateWithSamePatchAccepted: accept({ ...stateRevision, op: 'update' }),
  createWithoutBodyAccepted: accept(copy('revision', { op: 'create' })),
  stateAccepted: accept(stateRevision),
  createWithBodyAccepted: accept(copy('revision', { op: 'create', body: firstEvent })),
  claimUses: Object.keys(claim).filter(k => k === 'status' || k === 'state'),
  docMentionsDisputedInClaim: dm.slice(dm.indexOf('### 3.5 '), dm.indexOf('### 3.6 ')).includes('disputed'),
  withSupersededBy: accept({ ...claim, status: 'superseded', superseded_by: 'cl_00002' }),
  auditPrevHash: accept(copy('audit', { prev_hash: sha('previous') })),
  auditSeal: accept(copy('audit', { action: 'seal' })),
  auditGapNote: accept(copy('audit', { action: 'gap_note' })),
  auditExpired: accept(copy('audit', { result: 'expired' })),
});
assert(!accept(stateRevision));
const seal = { ...firstEvent, retraction: { policy: 'seal' } };
const probes = {
  grantWithExpiry: copy('authorization', { expires_at: task.lease.expires_at }),
  identityWithDevices: copy('identity', { devices: [] }),
  sentWithNullTime: { ...action, state: 'sent', sent_at: null },
  irreversibleWithoutReason: { ...action, state: 'irreversible', irreversible_reason: null },
  runningWithoutLease: { ...task, state: 'running', lease: null },
  failedWithNullReason: copy('retraction', { state: 'failed', failure: null }),
  sealWithoutKeyId: seal,
  grantWithWildcard: copy('authorization', { scope: ['*'] }),
  relationshipWithDuplicateParty: copy('relationship', {
    parties: [example('relationship').parties[0], example('relationship').parties[0]],
  }),
  tinyPromotion: copy('persona_delta', { promotion: { from: 'feeling', episodes: 1, span_days: 1 } }),
  mismatchedMessageId: copy('sync_message', { message_id: 'sy_different' }),
};
const invalidDate = { ...action, sent_at: '2026-02-30T12:00:00Z' };
const book = [...Object.values(probes), stateRevision, invalidDate];
const checkBook = cli('validate', { [examplePath]: book.map(r => JSON.stringify(r)).join('\n') });
const flags = checkBook.lines.filter(s => /^(PASS|FAIL) /.test(s)).map(s => s.startsWith('PASS'));
assert.equal(flags.length, book.length);
const keys = [...Object.keys(probes), 'stateRevision', 'invalidCalendarDate'];
show('shape-only', Object.fromEntries(keys.map((k, i) => [k, { mini: flags[i], ajv: accept(book[i]) }])));
show('example-context', {
  sameFirstOwnerRev: examples.filter(r => r.owner === examples[0].owner && r.rev === 1).length,
  count: examples.length,
  evidence: examples.flatMap(r => (r.evidence || []).filter(e => e?.event_id)
    .map(e => {
      const text = examples.find(x => x.id === e.event_id)?.content?.text;
      return { kind: r.kind, span: e.span, textChars: text?.length,
        substring: text?.includes(e.quote), halfOpenMatch: text?.slice(...e.span) === e.quote };
    })),
});

// Mutation controls test whether the checker observes an actual edit. The files
// and original assertions on disk never change.
const change = (name, rewrite) => {
  const before = read(name);
  const after = rewrite(before);
  assert.notEqual(after, before, name + ': test made no change');
  return cli('consistency-check', { [name]: after }).code;
};
const editSchema = update => change(schemaPath, original => {
  const parsed = JSON.parse(original);
  update(parsed);
  return JSON.stringify(parsed, null, 2) + '\n';
});
const checks = {
  controlDropClaimHeading: change('data-model.md', s => s.replace('### 3.5 Claim', '### Removed Claim')),
  removeOneOfBranchOnly: editSchema(obj => { obj.oneOf.pop(); }),
  removeGrantEpochProperty: editSchema(obj => {
    const grant = obj.definitions.authorization;
    delete grant.properties.grant_epoch;
    grant.required = grant.required.filter(key => key !== 'grant_epoch');
  }),
  removeArchitecture: change('architecture.md', () => ''),
  moveActionOwner: change('module-specifications.md', s =>
    s.replace('、`external_action`（发起与状态机）', '').replace('M7 连续性协议', 'M7 `external_action` 连续性协议')),
  dropRenewal: change('state-transitions.md', s => s.replace(/^.*renewLease.*$/m, '')),
  alterClaimField: change('schemas/KINDS.md', s => s.replace(/(\| claim .+?)`status`/, '$1`state`')),
  dropAuthorizationStateOp: change('state-transitions.md', s =>
    s.replace(/## 4\. authorization[\s\S]+?(?=## 5\.)/, section => section.replaceAll('op=state', 'op=other'))),
};
assert.equal(checks.controlDropClaimHeading, 1);
show('checker-exit', checks);

// Pure, fixed-commit reference functions. No runtime client, transport or plugin.
const loadFixture = name => import('data:text/javascript;base64,' +
  Buffer.from(read('protocol-tests/' + name + '.mjs')).toString('base64'));
const { ALLOWED, TERMINAL, checkTransition } = await loadFixture('transitions');
const tests = read('protocol-tests/transitions.test.mjs');
const cases = [...tests.matchAll(/\['([a-z_]+)', '([a-z]+)', '([a-z]+)'\]/g)]
  .map(([, kind, from, to]) => [kind, from, to]).filter(([k]) => Object.hasOwn(ALLOWED, k));
const covered = new Set(cases.map(row => row.join('/')));
let pairs = 0, allowedPairs = 0, explicitlyAllowed = 0, terminalPairs = 0, vacuous = 0;
const deadEnds = {};
for (const kind of Object.keys(ALLOWED)) {
  const values = defs[kind].properties[kind === 'claim' ? 'status' : 'state'].enum;
  deadEnds[kind] = [];
  for (const from of values) {
    let edges = 0;
    for (const to of values) {
      pairs++;
      const allowed = checkTransition(kind, from, to).ok;
      if (allowed) {
        edges++;
        allowedPairs++;
        if (covered.has([kind, from, to].join('/'))) explicitlyAllowed++;
      }
      if (TERMINAL[kind].has(from)) {
        terminalPairs++;
        assert(!allowed, 'terminal has outgoing edge: ' + [kind, from, to].join('/'));
      }
    }
    if (!edges && !TERMINAL[kind].has(from)) deadEnds[kind].push(from);
  }
  vacuous += TERMINAL[kind].size * Object.values(ALLOWED[kind]).length;
}
show('transitions', {
  pairs, allowedPairs, covered: covered.size, explicitlyAllowed, terminalPairs, originalTerminalChecks: vacuous,
  noOutgoingButNotTerminal: deadEnds,
  probes: ['task/leased/open', 'task/failed/open', 'task/failed/leased', 'authorization/pending/expired',
    'external_action/failed/sent', 'claim/sealed/retracted', 'episode/superseded/retracted',
    'retraction/failed/destroying'].map(edge => [edge, checkTransition(...edge.split('/')).ok]),
});

const { Sender, Receiver, canonical, hashRecord } = await loadFixture('sync-cursor');
const pair = () => [new Sender('fixture_stream'), new Receiver('fixture_stream')];
const event = (s, rev) => s.write('raw_event', 'ev_test_' + rev, rev);
const put = rec => {
  const [s, r] = pair();
  const { kind, id, rev, ...rest } = rec;
  s.write(kind, id, rev, rest);
  const batch = s.makeBatch();
  r.receive(batch);
  return { r, batch, fields: Object.keys(JSON.parse(JSON.stringify(batch.records[0]))) };
};
const grant = example('authorization');
const a = put(grant);
const t = put(example('retraction'));
show('natural-roundtrip', {
  grantEpochIn: grant.grant_epoch, identityExampleEpoch: example('identity').auth_epoch,
  grantOut: a.r.grants.get(grant.id), ownerOut: a.r.ownerAuthEpoch, grantKeys: a.fields,
  targetIn: !!example('retraction').target.id,
  targetTracked: t.r.retracted.has(example('retraction').target.id), retractionKeys: t.fields,
  embeddedSenderIsSchemaRecord: accept(a.batch), sameSeqDifferentBatchAckHash:
    a.r.acks[0].hash === t.r.acks[0].hash,
});
const revisedText = { ...firstEvent, content: { ...firstEvent.content, text: 'fixture variant' } };
assert(accept(firstEvent) && accept(revisedText));
assert.notEqual(firstEvent.content.text, revisedText.content.text);
const projected = put(firstEvent).batch;
const variant = put(revisedText).batch;
show('body-binding', {
  bothSchemaValid: true, sameRecordDigest: hashRecord(firstEvent) === hashRecord(revisedText),
  sameWireImage: JSON.stringify(projected) === JSON.stringify(variant),
  ownerInBatch: Object.hasOwn(projected.records[0], 'owner'),
});

const vector = { kind: 'raw_event', id: 'ev_test_1', rev: 1 };
const json = JSON.stringify({ epoch: null, id: vector.id, kind: vector.kind, rev: 1, state: null, target_id: null });
show('hash-vector', {
  expectedInput: json, expectedSHA256: sha(json), selected: canonical(vector), observed: hashRecord(vector),
  ackSelected: canonical(a.batch),
});

// Receiver event traces: summarize state only. Do not treat these as a network test.
{
  const [s, r] = pair();
  s.write('authorization', 'au_test_0', 1, { epoch: 1, state: 'active' });
  s.write('authorization', 'au_test_0', 2, { epoch: 2, state: 'revoked' });
  const both = s.makeBatch();
  const late = pair()[1];
  // Same disputed revision, two orders. No threads or concurrent storage.
  const versions = both.records.map(rec => rec.state);
  function present(receiver, states) {
    const sender = new Sender('fixture_stream');
    for (const state of states) {
      sender.write('authorization', 'au_test_0', 1, { state, epoch: 1 });
    }
    receiver.receive(sender.makeBatch());
    return { state: receiver.grants.get('au_test_0').state, conflict: receiver.conflicts[0]?.reason };
  }
  show('concurrent-proposals', {
    versions: both.records.length, uniqueBareIds: new Set(both.records.map(rec => rec.id)).size,
    activeFirst: present(r, versions), revokedFirst: present(late, versions.toReversed()),
  });
}
{
  const [s, r] = pair();
  event(s, 1);
  const first = s.makeBatch();
  const later = s.makeBatch({ fromRev: 0 });
  const gap = r.receive(later);
  const restored = r.receive(first);
  const duplicate = r.receive(first);
  const next = new Sender('fixture_stream');
  event(next, 2);
  const reset = r.receive(next.makeBatch({ fromRev: 1 }));
  show('resume', { generatedSeq: [first.seq, later.seq], gap, restored,
    trackedRecords: r.applied.size, repeatReturnsAck: Object.hasOwn(duplicate, 'ack'),
    resetSender: reset, newRecordTracked: r.applied.has('ev_test_2') });
  assert.equal(r.ackSeq, 2);
}
{
  const [s, r] = pair();
  s.write('authorization', 'au_test_1', 1, { epoch: 2, state: 'active' });
  r.receive(s.makeBatch());
  s.write('authorization', 'au_test_1', 2, { epoch: 2, state: 'revoked' });
  event(s, 3);
  const result = r.receive(s.makeBatch({ fromRev: 1 }));
  const ack = r.acks.at(-1);
  const resume = s.makeBatch({ fromRev: ack.applied_rev });
  show('mixed-conflict', { result, conflict: r.conflicts.at(-1)?.reason,
    storedGrantRev: r.applied.get('au_test_1').rev, appliedRev: ack.applied_rev,
    resumeRecords: resume.records.length, emptyRange: resume.rev_range });
}
{
  const [s, r] = pair();
  s.write('authorization', 'au_test_2', 1, { epoch: 4, state: 'revoked' });
  s.write('authorization', 'au_test_2', 2, { epoch: 3, state: 'active' });
  r.receive(s.makeBatch());
  assert.equal(r.grants.get('au_test_2').state, 'revoked');
  assert.equal(r.conflicts.at(-1).reason, 'stale-grant-epoch');
  show('old-grant-control', { state: r.grants.get('au_test_2').state, reason: r.conflicts.at(-1).reason });
}
{
  const [s, r] = pair();
  for (const rev of [1, 2]) {
    s.write('raw_event', 'ev_test_1', rev);
    r.receive(s.makeBatch({ fromRev: rev - 1 }));
  }
  show('immutable-event', { latest: r.applied.get('ev_test_1').rev, rejected: r.errors.length,
    conflicts: r.conflicts.length, representationContainsContent: 'content' in r.applied.get('ev_test_1') });
}
show('scope', 'pinned observations only; no Stage 7 network, signature, persistence or deployment verdict from exit code');
