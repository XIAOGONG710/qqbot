// 只在控制进程使用。每次写入都在同一 SQLite 写锁下重放、判定、追加并移动末尾。
// 摘要用于检查本地损坏。能替换整个数据库的操作者仍在信任边界内。
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import { bodyCommitment, canonicalValue } from '../../../protocol-tests/v4/hash.mjs';

const schema = `
  CREATE TABLE events(n INTEGER PRIMARY KEY, body TEXT NOT NULL, digest TEXT NOT NULL) STRICT;
  CREATE TABLE head(id INTEGER PRIMARY KEY CHECK(id=1), n INTEGER NOT NULL, digest TEXT NOT NULL) STRICT;
  INSERT INTO head VALUES(1,0,'');
  CREATE TRIGGER no_update BEFORE UPDATE ON events BEGIN SELECT raise(ABORT,'immutable'); END;
  CREATE TRIGGER no_delete BEFORE DELETE ON events BEGIN SELECT raise(ABORT,'immutable'); END;
  CREATE TRIGGER no_replace BEFORE INSERT ON events WHEN NEW.n != (SELECT n+1 FROM head)
    BEGIN SELECT raise(ABORT,'immutable'); END;
`;

function transaction(file, readOnly, work) {
  if (!lstatSync(file).isFile()) throw new Error('invalid_path');
  const db = new DatabaseSync(file, { readOnly, timeout: 5000 });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    if (!readOnly) db.exec('PRAGMA synchronous=FULL');
    db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    const result = work(db);
    db.exec('COMMIT');
    return result;
  } finally {
    // 失败时关闭连接会回滚尚未提交的事务。
    db.close();
  }
}

function replay(db) {
  const log = [];
  let last = '';
  for (const { n, body, digest } of db.prepare('SELECT n,body,digest FROM events ORDER BY n').iterate()) {
    if (n !== log.length + 1 || digest !== bodyCommitment([n, last, body])) throw new Error('damaged_log');
    log.push(JSON.parse(body));
    last = digest;
  }
  const head = db.prepare('SELECT n,digest FROM head WHERE id=1').get();
  if (!log.length || head?.n !== log.length || head.digest !== last) throw new Error('damaged_log');
  return { log, last };
}

function insert(db, n, last, event) {
  if (!event || Object.getPrototypeOf(event) !== Object.prototype) throw new Error('invalid_event');
  const body = canonicalValue(event);
  if (!same(event, JSON.parse(body))) throw new Error('invalid_event');
  const digest = bodyCommitment([n, last, body]);
  db.prepare('INSERT INTO events(n,body,digest) VALUES(?,?,?)').run(n, body, digest);
  const result = db.prepare('UPDATE head SET n=?,digest=? WHERE id=1 AND n=? AND digest=?')
    .run(n, digest, n - 1, last);
  if (result.changes !== 1) throw new Error('head_changed');
}

export function createLog(file, first) {
  closeSync(openSync(file, 'wx', 0o600));
  transaction(file, false, db => {
    db.exec(schema);
    insert(db, 1, '', first);
  });
}

export function viewLog(file) {
  return transaction(file, true, db => replay(db).log);
}

export function append(file, choose) {
  transaction(file, false, db => {
    const { log, last } = replay(db);
    const n = log.length + 1;
    const event = choose(log);
    if (event !== null) insert(db, n, last, event);
  });
}
