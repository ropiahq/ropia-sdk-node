/**
 * Polls a condition every 5 ms until it holds.
 *
 * @param condition - Checked repeatedly.
 * @param what - What is being waited for, phrased so the timeout reads as a
 * sentence: `timed out waiting for ${what}`.
 * @param timeoutMs - How long to wait before giving up.
 * @throws If the condition has not held within `timeoutMs`.
 */
export async function until(condition: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
