/**
 * What went wrong, as an error the application can read. Checks never throw
 * one of these: they reach you through the `error` event and
 * `status.lastError`.
 */
export class RopiaError extends Error {
  override name = 'RopiaError';
  /**
   * Ropia's own error code, `HTTP_<status>` where its reply carried none, or
   * one of NETWORK, PROTOCOL, STREAM_CLOSED, STREAM_IDLE, RULESET_REJECTED,
   * RULESET_DIVERGED, DOWNLOAD_FAILED, CREDENTIAL_REVOKED.
   */
  readonly code: string;
  /** The HTTP status Ropia answered with, when the error came from a reply. */
  readonly status: number | undefined;
  /** True when retrying cannot succeed until the credential or an option changes. */
  readonly fatal: boolean;
  /** @internal */ retryAfterMs: number | undefined;

  /**
   * Builds an error. `fatal` defaults to false, so an error is worth retrying
   * unless the caller says it is not.
   */
  constructor(code: string, message: string, options: { status?: number; fatal?: boolean; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.status = options.status;
    this.fatal = options.fatal === true;
  }
}

/**
 * Reads Ropia's reply to a failed request. A 400, 401 or 403 is fatal: no
 * amount of retrying fixes a credential or a malformed request.
 */
export async function rejection(response: Response): Promise<RopiaError> {
  let code = 'HTTP_' + response.status;
  let message = `Ropia answered ${response.status}.`;
  try {
    const body = (await response.json()) as { error?: { code?: unknown; message?: unknown } };
    if (typeof body.error?.code === 'string') code = body.error.code;
    if (typeof body.error?.message === 'string') message = body.error.message;
  } catch {
    await response.body?.cancel().catch(() => {});
  }
  const status = response.status;
  const error = new RopiaError(code, message, { status, fatal: status === 400 || status === 401 || status === 403 });
  const retryAfter = Number(response.headers.get('retry-after'));
  if (retryAfter > 0) error.retryAfterMs = Math.min(retryAfter, 300) * 1000;
  return error;
}
