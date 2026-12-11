type GraphError = {
  code?: number;
  message?: string;
  error_subcode?: number;
  error_data?: unknown;
};

type RaiseHttpError = (status: 400 | 500, detail: GraphError | string) => never;

const clientErrorCodes = new Set([100, 131008, 131009]);

export function isMissingCloudApiSendResponse(error: unknown) {
  if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 400) {
    return false;
  }

  const message = 'message' in error && error.message;
  return (
    Array.isArray(message) &&
    message.length === 1 &&
    typeof message[0] === 'string' &&
    /^TypeError: Cannot read properties of (undefined|null) \(reading 'message'\)$/.test(message[0])
  );
}

export function validateCloudApiSendResult<T>(result: T, raiseHttpError: RaiseHttpError): T {
  if (result == null) {
    throw { status: 502, error: 'Bad Gateway', message: ['No response from the messaging provider'] };
  }

  const response = result as GraphError & { key?: unknown };
  if (typeof result !== 'object' || response.key || !(response.error_data || typeof response.message === 'string')) {
    return result;
  }

  const { code, message, error_subcode, error_data } = response;
  if (typeof code !== 'number') {
    return raiseHttpError(500, 'The messaging provider failed to send the message');
  }

  return raiseHttpError(clientErrorCodes.has(code) ? 400 : 500, { code, message, error_subcode, error_data });
}
