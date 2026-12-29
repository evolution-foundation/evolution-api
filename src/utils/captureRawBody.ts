import { IncomingMessage, ServerResponse } from 'http';

export type RawBodyRequest = IncomingMessage & { rawBody?: Buffer };

export function captureRawBody(req: RawBodyRequest, _res: ServerResponse, buf: Buffer): void {
  req.rawBody = buf;
}
