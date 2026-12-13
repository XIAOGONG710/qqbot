// 子进程工作器：只做一件被父进程指定的事，用于真进程崩溃/并发测试。
// 用法：node worker.mjs <action> <dir> [args...]
import { SharedConfirmationLayer2 } from '../../lib/layer2.mjs';

const [action, dir, ...args] = process.argv.slice(2);
const layer = new SharedConfirmationLayer2({ dir, actor: 'worker' });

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
  default:
    throw new Error(`unknown action ${action}`);
}
