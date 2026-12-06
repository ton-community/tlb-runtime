const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const { abiToTLB } = require('../tolk-abi.js');

for (const name of ['OwnerCounter', 'Counter', 'AliasAddress']) {
    const dir = mkdtempSync(join(tmpdir(), 'tlb-runtime-'));
    try {
        const abi = readFileSync(join(__dirname, '../testdata/tolk', name + '.abi.json'), 'utf8');
        writeFileSync(join(dir, 'schema.tlb'), abiToTLB(JSON.parse(abi)));
        execFileSync(process.env.TLBC_BIN || 'tlbc', ['-o', 'schema-auto', '-n', 'schema::gen', '-z', 'schema.tlb'], {
            cwd: dir,
            stdio: 'inherit',
        });
        for (const ext of ['h', 'cpp']) {
            if (!statSync(join(dir, 'schema-auto.' + ext)).size) throw new Error('Empty tlbc output for ' + name);
        }
        process.stdout.write(name + ' compiled\n');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
