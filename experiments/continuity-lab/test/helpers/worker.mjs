// 子进程工作器：只做一件被父进程指定的事，用于真进程崩溃/并发测试。
// 用法：node worker.mjs <action> <dir> [args...]
// 出错时 stderr 打 <错误类名>: <消息>，退出码 2，父进程据此判断失败原因。
import { SharedConfirmationLayer2 } from '../../lib/layer2.mjs';

const [action, dir, ...args] = process.argv.slice(2);

try {
  const layer = new SharedConfirmationLayer2({ dir, actor: process.env.SC_ACTOR ?? 'worker' });
  switch (action) {
    case 'withdraw':
      layer.withdraw(args[0], { reason: 'crash-test' });
      break;
    case 'ensure':
      layer.ensureEvent({ source: args[0], text: args[1], actor: args[2] ?? 'worker' });
      break;
    case 'read': {
      const view = layer.read();
      process.stdout.write(JSON.stringify(view));
      break;
    }
    case 'revoke':
      layer.revokeActor();
      break;
    case 'append':
      layer.appendEvent({ source: args[0], text: args[1] });
      break;
    case 'revision':
      process.stdout.write(String(layer.revision()));
      break;
    case 'pending':
      process.stdout.write(JSON.stringify(layer.pendingExternals()));
      break;
    case 'external-begin':
      process.stdout.write(layer.beginExternal({ tool: args[0], summary: args[1] ?? '' }));
      break;
    case 'external-commit':
      layer.commitExternal(args[0]);
      break;
    case 'claim':
      process.stdout.write(JSON.stringify(layer.claimTask({ taskId: args[0], ttlMs: Number(args[1] ?? 60_000) })));
      break;
    default:
      throw new Error(`unknown action ${action}`);
  }
} catch (error) {
  process.stderr.write(`${error?.constructor?.name ?? 'Error'}: ${error?.message ?? error}\n`);
  process.exit(2);
}
