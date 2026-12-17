/**
 * Release-metadata compatibility checks.
 *
 * The plugin is installed into a DSH profile, so its peer ranges determine
 * whether a supported Harness release can install the bundle at all. Keep the
 * declared release line in sync with the runtime contract exercised by the
 * integration tests.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const packageUrl = new URL('../package.json', import.meta.url);

async function manifest() {
  return JSON.parse(await readFile(packageUrl, 'utf8'));
}

test('the release manifest matches the verified 0.2–0.3 runtime package surface', async () => {
  const pkg = await manifest();
  // The version itself is free to move; what must not move silently is the
  // lockfile copy of it, which `npm install` would otherwise rewrite on the
  // first run after a bump.
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'release version must be a plain semver');
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(lock.version, pkg.version, 'package-lock.json version must match package.json');
  assert.equal(lock.packages[''].version, pkg.version, 'the lockfile root package must match package.json');
  const dshPeers = Object.entries(pkg.peerDependencies)
    .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'));

  assert.ok(dshPeers.length > 0, 'expected DSH peer dependencies');
  for (const [name, range] of dshPeers) {
    assert.match(
      range,
      /^>=0\.2\.0-rc\.1$/,
      `${name} must require DSH >=0.2.0-rc.1`,
    );
  }
  assert.ok(
    !Object.hasOwn(pkg.peerDependencies, '@deepseek-ai/dsh-client-runtime'),
    'the removed dsh-client-runtime package must not block installation',
  );
  assert.ok(
    !pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-runtime'),
    'the Web client must not request the removed dsh-client-runtime package',
  );
  assert.ok(
    !pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings-plugins'),
    'the Web client must not request the package removed in 0.3',
  );
  assert.ok(
    pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'),
    'the Web client must wait for the settings shell that declares settings.section',
  );
});

test('the settings page registers into the slot both 0.2 and 0.3 declare', async () => {
  const source = await readFile(new URL('../src/client/index.js', import.meta.url), 'utf8');
  // settings.plugins.tab was removed in 0.3; settings.section exists in both
  // lines, so the page keeps one registration that mounts on either host.
  assert.match(source, /slots\.inject\('settings\.section'/);
  assert.doesNotMatch(source, /slots\.inject\('settings\.plugins\.tab'/);
  const built = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(built, /settings\.section/);
  assert.doesNotMatch(built, /name:\s*"settings\.plugins\.tab"/);
});
