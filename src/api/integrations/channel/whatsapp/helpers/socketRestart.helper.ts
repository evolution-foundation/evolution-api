export class SocketRestartError extends Error {}

export function shouldHandleSocketClose(error: unknown): boolean {
  return !(error instanceof SocketRestartError);
}
