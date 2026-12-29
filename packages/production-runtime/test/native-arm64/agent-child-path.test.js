// ACC-ACP-001/002. Compile the real helper with unprivileged identity doubles.
// The environment, execv and bare executable lookup are real.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const base = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
const extended = base + ':/opt/homebrew/bin'
const scripts = fileURLToPath(new URL('../../../../scripts/', import.meta.url))
const harness = String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int step(const char *name) {
    fprintf(stderr, "%s ", name);
    return strcmp(getenv("FAIL_AT"), name) == 0;
}
static uid_t effective(void) {
    static int dropped;
    if (!dropped++) return step("root") ? 502 : 0;
    return step("euid") ? 0 : 502;
}
#define geteuid() effective()
#define setgroups(n,g) ((n) != 0 || (g) != NULL || step("clear"))
#define setgid(g) ((g) != 20 || step("setgid"))
#define setuid(u) ((u) != 502 || step("setuid"))
#define getuid() (step("uid") ? 0 : 502)
#define getgid() (step("gid") ? 0 : 20)
#define getegid() (step("egid") ? 0 : 20)
#define setenv(k,v,w) (step("update") ? -1 : setenv(k,v,w))
#define execv(p,a) (step("exec"), execv(p,a))
#include "dsh-agent-spawn-helper.c"
`

test('only the verified ordinary child gets the optional tool suffix', { skip: process.platform !== 'darwin' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-child-path-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const helper = join(root, 'helper')
  const build = spawnSync('/usr/bin/clang', ['-Wall', '-Wextra', '-Werror', '-I', scripts, '-x', 'c', '-', '-o', helper],
    { input: harness, encoding: 'utf8' })
  assert.equal(build.status, 0, build.stderr)
  const parent = process.env.PATH
  const order = 'root clear setgid setuid uid euid gid egid'
  const args = ['two words', '$literal']
  function run(path, fail = '') {
    const probe = 'console.log(JSON.stringify([process.env.PATH, process.execPath, ...process.argv.slice(1)]))'
    return spawnSync(helper, ['502', '20', process.execPath, '-e', probe, ...args], {
      env: { FAIL_AT: fail, ...(path === null ? {} : { PATH: path }) }, encoding: 'utf8',
    })
  }
  for (const path of [base, '', null, '/custom/bin', base + ':', extended]) {
    const result = run(path)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr.trim(), order + (path === base ? ' update exec' : ' exec'))
    assert.deepEqual(JSON.parse(result.stdout), [path === base ? extended : path, process.execPath, ...args])
  }
  for (const failure of [...order.split(' '), 'update']) {
    const result = run(base, failure)
    assert.equal(result.status, 2, failure)
    assert.equal(result.stdout, '')
    assert.doesNotMatch(result.stderr, failure === 'update' ? /exec / : /update |exec /)
  }
  assert.equal(process.env.PATH, parent)

  // Mirror the observed child directories so the test never runs a host's rg.
  const [path] = JSON.parse(run(base).stdout)
  const lookup = () => spawnSync('rg', [], { env: { PATH: path.split(':').map(dir => join(root, dir)).join(':') } })
  const install = (dir, program) => {
    mkdirSync(join(root, dir), { recursive: true })
    symlinkSync(program, join(root, dir, 'rg'))
  }
  assert.equal(lookup().error?.code, 'ENOENT')
  install('/opt/homebrew/bin', '/usr/bin/true')
  assert.equal(lookup().status, 0)
  install('/usr/local/bin', '/usr/bin/false')
  assert.equal(lookup().status, 1)
})
