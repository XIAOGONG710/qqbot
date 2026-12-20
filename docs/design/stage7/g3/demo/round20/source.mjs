// 只读 Git 与本轮测试。由宿主传入刚审核的完整提交号，绝不从页面或模型接受分支与命令。
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { describe, validCommit } from './progress.mjs';

const branch = 'stage7-g3-review-fixes';
const origins = new Set(['git@github.com:XIAOGONG710/qqbot.git', 'https://github.com/XIAOGONG710/qqbot.git']);
const root = 'docs/design/stage7/';
const marker = root + 'g3/demo/round20/checkpoint.json';
const files = /^(?:README\.md|risk-register\.md|report-round20\.md|g3\/(?:README\.md|test-output-round20\.txt|demo\/round20\/[a-z0-9.-]+\.(?:mjs|md|json)|test\/round20-[a-z0-9.-]+\.mjs))$/i;

export function checkTip(expected, tip) {
  if (!validCommit(expected) || tip.branch !== branch || tip.head !== expected || tip.remote !== expected
    || !origins.has(tip.origin) || tip.dirty !== false || !Array.isArray(tip.parents) || tip.parents.length !== 1
    || !validCommit(tip.parents[0]) || tip.parents[0] === expected || !Array.isArray(tip.changed)
    || !tip.changed.includes(marker) || tip.changed.some(p => !p.startsWith(root) || !files.test(p.slice(root.length)))) {
    throw new Error('wrong_release');
  }
  return tip.parents[0];
}

export function tally(text) {
  const counts = {};
  for (const [, name, digits] of text.matchAll(/^ℹ (tests|pass|fail|skipped|cancelled|todo) (\d+)\r?$/gm)) {
    if (Object.hasOwn(counts, name)) throw new Error('ambiguous_suite');
    counts[name] = Number(digits);
  }
  const { tests, pass: passed, fail: failed, skipped, cancelled, todo } = counts;
  if (!Number.isSafeInteger(tests) || tests <= 0 || tests !== passed
    || failed !== 0 || skipped !== 0 || cancelled !== 0 || todo !== 0) throw new Error('incomplete_suite');
  return { passed, failed, skipped };
}

export function collect(expected, io) {
  if (!validCommit(expected)) throw new Error('invalid_commit');
  const before = io.tip();
  const parent = checkTip(expected, before);
  const data = JSON.parse(io.load(expected));
  const checks = { commit: expected, ...tally(io.run()) };
  describe(data, checks);
  const after = io.tip();
  if (!same(before, after) || checkTip(expected, after) !== parent) throw new Error('release_moved');
  return { data, checks, parent };
}

export function repository() {
  const cwd = fileURLToPath(new URL('../../../../../../', import.meta.url));
  const run = (program, args) => execFileSync(program, args, { cwd, encoding: 'utf8', windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' } });
  const git = (...args) => run('git', args).trim();
  return {
    cwd,
    tip() {
      const origin = git('remote', 'get-url', 'origin');
      if (!origins.has(origin)) throw new Error('wrong_origin');
      const ref = 'refs/heads/' + branch;
      const remote = git('ls-remote', '--exit-code', '--heads', 'origin', ref).split('\t');
      if (!validCommit(remote[0]) || remote.length !== 2 || remote[1] !== ref) throw new Error('remote_unknown');
      const [head, ...parents] = git('rev-list', '--parents', '-n', '1', 'HEAD').split(' ');
      const changed = git('diff-tree', '-r', '--no-commit-id', '--no-renames', '--name-only', '-z', head)
        .split('\0').filter(Boolean);
      return { branch: git('branch', '--show-current'), head, parents, origin, remote: remote[0],
        dirty: git('status', '--porcelain', '--untracked-files=all', '--', root) !== '', changed };
    },
    load(commit) { return git('show', commit + ':' + marker); },
    run() {
      const tests = git('ls-files', '-z', '--', root + 'g3/test/round20-*.test.mjs').split('\0').filter(Boolean);
      if (!tests.length) throw new Error('no_tests');
      return run(process.execPath, ['--test', '--test-reporter=spec', '--test-timeout=60000', ...tests]);
    },
  };
}
