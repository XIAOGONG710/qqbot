// 仅由离线进程测试派生。崩溃点在测试进程里放置，控制端和实际客户端均无故障开关。
import { DatabaseSync } from 'node:sqlite';
import { decide, settle } from '../demo/round19/writer.mjs';
import { proof } from './round19-fixtures.mjs';

process.once('message', ({ file, task, ticket, snapshot }) => {
  if (task === 'before_commit' || task === 'after_commit') {
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === 'COMMIT' && task === 'before_commit') process.exit(81);
      const result = exec.call(this, sql);
      if (sql === 'COMMIT' && task === 'after_commit') process.exit(82);
      return result;
    };
  }
  try {
    if (task === 'settle') {
      settle(file, ticket.id, proof(snapshot, ticket.after));
      process.send({ verified: true });
    } else {
      const patch = decide(file, { ticket, decision: task === 'decline' ? 'decline' : 'accept' }, snapshot);
      process.send({ patch, id: ticket.id });
    }
  } catch (error) {
    process.send({ code: error.message });
  }
});
process.send('ready');
