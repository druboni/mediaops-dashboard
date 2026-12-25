import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { checkDeployStatus } from '../server/deployStatus.js'

const path = join(dirname(process.env.CONFIG_PATH), 'deploy-status.json')
const write = (o) => writeFileSync(path, JSON.stringify(o))

test('deploy outcomes are reported once each, stale ones skipped at startup', () => {
  const now = Date.now()
  write({ result: 'deployed', sha: 'a', message: 'v1 deployed', at: now - 60 * 60_000 })
  assert.equal(checkDeployStatus(now), null, 'an hour-old outcome at startup is old news')
  write({ result: 'failed', sha: 'b', message: 'v2 rolled back', at: now })
  assert.equal(checkDeployStatus(now)?.sha, 'b')
  assert.equal(checkDeployStatus(now), null, 'same outcome again is not re-reported')
})
