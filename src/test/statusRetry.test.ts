import * as assert from 'assert';
import { NotFoundError, ServiceXHttpError } from '../serviceXApi';
import { readStatus, statusFailure } from '../statusRetry';

suite('Status retries', () => {
  test('stops after three retries and identifies an extension failure', async () => {
    const delays: number[] = [];
    let calls = 0;
    await assert.rejects(readStatus(async () => {
      calls++;
      throw new TypeError('fetch failed');
    }, undefined, async ms => { delays.push(ms); }), error => {
      assert.strictEqual(statusFailure(error), 'Extension failed to check status · Connection failed after 4 attempts');
      return true;
    });
    assert.strictEqual(calls, 4);
    assert.deepStrictEqual(delays, [500, 1000, 2000]);
  });

  test('recovers from temporary failures and accepts a reported transform failure', async () => {
    const errors = [new ServiceXHttpError(503), new ServiceXHttpError(429), new DOMException('', 'TimeoutError')];
    const status = await readStatus(async () => {
      if (errors.length) throw errors.shift();
      return 'Fatal';
    }, undefined, async () => {});
    assert.strictEqual(status, 'Fatal');
  });

  test('skips retries for permanent errors and dropped rows', async () => {
    for (const error of [new NotFoundError(), new ServiceXHttpError(403), new TypeError('fetch failed')]) {
      let calls = 0;
      await assert.rejects(readStatus(async () => {
        calls++;
        throw error;
      }, () => false, async () => { assert.ok(error instanceof TypeError); }), error);
      assert.strictEqual(calls, 1);
    }
  });
});
