import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'init-'));
  await cp('package.json', join(dir, 'package.json'));
  await cp('.env.example', join(dir, '.env.example'));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

describe('scripts/init.sh', () => {
  it('names the package, the service and the database after the service', async () => {
    execFileSync('sh', ['scripts/init.sh', 'bp-catalog', dir]);
    expect(JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).name).toBe('@barpraza/bp-catalog');
    const env = await readFile(join(dir, '.env.example'), 'utf8');
    expect(env).toContain('SERVICE_NAME=bp-catalog');
    expect(env).toContain('DB_NAME=bp_catalog');
    expect(env).toContain('DB_USER=bp_catalog');
  });

  it('links openapi to the contract of the service', async () => {
    const link = await readFile(join(dir, 'openapi.link'), 'utf8');
    expect(link.trim()).toBe('node_modules/@barpraza/contracts/openapi/catalog.yaml');
  });

  it('refuses a missing name', () => {
    expect(() => execFileSync('sh', ['scripts/init.sh'], { stdio: 'pipe' })).toThrow();
  });
});
