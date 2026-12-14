import { ServiceXHttpError } from './serviceXApi';

const retryDelays = [500, 1000, 2000];

function temporary(error: unknown): boolean {
  if (error instanceof ServiceXHttpError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return error instanceof Error &&
    (error.name === 'TimeoutError' || error.message === 'fetch failed');
}

/** Retry only read operations. A reported Fatal transform is a successful lookup. */
export async function readStatus<T>(
  read: () => Promise<T>,
  active = () => true,
  sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (!temporary(error)) throw error;
      if (attempt === retryDelays.length) {
        const reason = error instanceof ServiceXHttpError ? `HTTP ${error.status}`
          : error instanceof Error && error.name === 'TimeoutError' ? 'Request timed out'
          : 'Connection failed';
        throw new Error(`${reason} after ${attempt + 1} attempts`, { cause: error });
      }
      await sleep(retryDelays[attempt]);
      if (!active()) throw error;
    }
  }
}

export function statusFailure(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `Extension failed to check status · ${reason}`;
}
