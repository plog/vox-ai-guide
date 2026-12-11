/**
 * The secrets panel is only useful if it is quiet on clean files and loud on real leaks.
 * Every value below is fake. Runs in a throwaway workspace and Claude folder.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-secrets-'));
process.env.CLAUDE_CONFIG_DIR = path.join(sandbox, 'claude');
fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR);
const ws = path.join(sandbox, 'ws');
fs.mkdirSync(ws);

const { scanSecrets } = require('../out/secrets.js');

try {
  fs.writeFileSync(
    path.join(ws, '.mcp.json'),
    `{
  // comments are allowed
  "mcpServers": {
    "a": { "command": "npx", "args": ["@types/node", "pkg@2.0.1", "git@github.com:org/repo.git"],
      "env": { "BYPASS_CACHE": "abcdefgh", "passthrough": "yes-please", "DB_PASSWORD": "hunter22",
               "API_KEY": "sk-...", "TOKEN_ENV": "Zq8vN2pL7xR4tY1wK9mB3cF6", "smtpPwd": "letmein1",
               "OTHER_TOKEN": "Zq8vN2pL7xR4tY1wK9mB3cF6aa", "owner": "jane.doe@acme-corp.io" } }
  },
}`,
  );
  const hits = scanSecrets(ws).filter((f) => f.file.endsWith('.mcp.json'));
  const where = hits.map((h) => h.where.split('.').pop());
  assert.ok(where.includes('DB_PASSWORD'), 'DB_PASSWORD flagged');
  assert.ok(where.includes('smtpPwd'), 'camelCase Pwd flagged');
  assert.ok(where.includes('OTHER_TOKEN'), 'opaque token flagged');
  assert.ok(where.includes('owner'), 'personal email flagged');
  for (const quiet of ['BYPASS_CACHE', 'passthrough', 'API_KEY', 'TOKEN_ENV']) {
    assert.ok(!where.includes(quiet), `${quiet} not flagged`);
  }
  assert.ok(!hits.some((h) => h.where.includes('args')), 'package names, versions and git remotes are not emails');
  for (const h of hits) {
    for (const v of ['hunter22', 'letmein1', 'Zq8vN2pL7x', 'jane.doe']) {
      assert.ok(!JSON.stringify(h).includes(v), 'a finding never carries the value');
    }
  }

  fs.writeFileSync(path.join(ws, 'CLAUDE.md'), 'x'.repeat(2 * 1024 * 1024 + 10));
  const big = scanSecrets(ws).find((f) => f.file.endsWith('CLAUDE.md'));
  assert.ok(big && /too large/.test(big.what), 'oversized file reported, not skipped');

  console.log('secrets: all checks passed');
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}
