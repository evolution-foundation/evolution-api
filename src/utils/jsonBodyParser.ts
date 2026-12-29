import { json, RequestHandler } from 'express';
import { IncomingMessage, ServerResponse } from 'http';

export type RawBodyRequest = IncomingMessage & { rawBody?: Buffer };

export function captureRawBody(req: RawBodyRequest, _res: ServerResponse, buf: Buffer): void {
  req.rawBody = buf;
}

export function jsonBodyParser(): RequestHandler {
  return json({ limit: '136mb', verify: captureRawBody });
}
