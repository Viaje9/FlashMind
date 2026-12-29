export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status:
      | 400
      | 401
      | 403
      | 404
      | 409
      | 410
      | 413
      | 422
      | 429
      | 502
      | 503,
    readonly details?: unknown,
  ) {
    super(message);
  }
}
