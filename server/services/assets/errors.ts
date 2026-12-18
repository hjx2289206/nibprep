export class MediaAssetError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, statusCode: number, message?: string, options?: { cause?: unknown }) {
    super(message ?? code, options);
    this.name = 'MediaAssetError';
    this.code = code;
    this.statusCode = statusCode;
  }
}
