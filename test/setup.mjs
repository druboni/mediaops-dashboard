// Loaded before every test file (see "test" in package.json): point MediaOps at
// a throwaway config folder so nothing reads or writes the real one.
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const dir = mkdtempSync(join(tmpdir(), 'mediaops-test-'))
process.env.CONFIG_PATH = join(dir, 'config.json')
process.env.BACKUP_DIR = join(dir, 'backups')
process.env.JWT_SECRET = 'test-secret'
process.env.CONTAINER_CHECK_RETRY_MS = '1'
