// Preloaded only by the negative CLI test. No filesystem operation is attempted.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';

mock.method(fs, 'mkdtemp', async () => assert.fail('private-environment-fixture'));
syncBuiltinESMExports();
