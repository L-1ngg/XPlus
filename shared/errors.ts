export class AppError extends Error {
  constructor(public code: string, message: string, public retryable = false) {
    super(message);
    this.name = 'AppError';
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请重试。';
}
