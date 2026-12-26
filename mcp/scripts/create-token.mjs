// Creates the create-only token and prints just its hash, which goes in
// backend/.env on the server. The token itself is never shown.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = process.env.EBLIOTEQUE_CONFIG_DIR || path.join(os.homedir(), '.config', 'eblioteque-mcp');
const file = path.join(dir, 'token');

if (fs.existsSync(file) && !process.argv.includes('--rotate')) {
    console.error(`${file} already exists. Use --rotate to replace it: the old token stops working once the server has the new hash.`);
    process.exit(1);
}

const token = crypto.randomBytes(32).toString('base64url');
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.rmSync(file, { force: true });
fs.writeFileSync(file, token + '\n', { mode: 0o600, flag: 'wx' });

console.error(`Token saved in ${file}. Add this line to backend/.env on the server:`);
console.log(`BOOK_INGEST_TOKEN_HASH=${crypto.createHash('sha256').update(token).digest('hex')}`);
