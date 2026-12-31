// Load the route index first, as src/main.ts does: abstract.router -> @exceptions -> routes/index.router
// has a cycle that only resolves when the index is evaluated before RouterBroker.
import '@api/routes/index.router';

import { GroupRouter } from '@api/routes/group.router';
import express, { ErrorRequestHandler } from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchGroupsByParticipant = vi.fn();

vi.mock('@api/server.module', () => ({
  groupController: { fetchGroupsByParticipant: (...args: unknown[]) => fetchGroupsByParticipant(...args) },
}));

const phone = ['5511', '987654321'].join('');
const groupJid = ['1203630', '00000001'].join('') + '@g.us';

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/group', new GroupRouter().router);
  // Same shape the app error handler gives to the exceptions thrown by the validators.
  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    res.status(err?.status ?? 500).json(err);
  };
  app.use(onError);

  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  fetchGroupsByParticipant.mockReset();
});

describe('GET /group/fetchGroupsByParticipant/:instanceName', () => {
  it('passes the instance and the participant to the controller and answers 200', async () => {
    fetchGroupsByParticipant.mockResolvedValue([{ id: groupJid, subject: 'Equipe' }]);

    const response = await fetch(`${baseUrl}/group/fetchGroupsByParticipant/my-instance?participant=${phone}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ id: groupJid, subject: 'Equipe' }]);
    expect(fetchGroupsByParticipant).toHaveBeenCalledTimes(1);
    expect(fetchGroupsByParticipant.mock.calls[0][0]).toMatchObject({ instanceName: 'my-instance' });
    expect(fetchGroupsByParticipant.mock.calls[0][1]).toEqual({ participant: phone });
  });

  it('answers 400 when the participant is missing', async () => {
    const response = await fetch(`${baseUrl}/group/fetchGroupsByParticipant/my-instance`);

    expect(response.status).toBe(400);
    expect(fetchGroupsByParticipant).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', ''],
    ['too short', '1234'],
    ['with unexpected characters', encodeURIComponent(`${phone}/../x`)],
    ['a group JID', encodeURIComponent(groupJid)],
  ])('answers 400 when the participant is %s', async (_name, participant) => {
    const response = await fetch(`${baseUrl}/group/fetchGroupsByParticipant/my-instance?participant=${participant}`);

    expect(response.status).toBe(400);
    expect(fetchGroupsByParticipant).not.toHaveBeenCalled();
  });

  it('answers 400 when the participant is informed more than once', async () => {
    const response = await fetch(
      `${baseUrl}/group/fetchGroupsByParticipant/my-instance?participant=${phone}&participant=${phone}`,
    );

    expect(response.status).toBe(400);
    expect(fetchGroupsByParticipant).not.toHaveBeenCalled();
  });

  it('does not let a query instanceName replace the instance in the path', async () => {
    fetchGroupsByParticipant.mockResolvedValue([]);

    await fetch(`${baseUrl}/group/fetchGroupsByParticipant/my-instance?participant=${phone}&instanceName=victim`);

    expect(fetchGroupsByParticipant.mock.calls[0][0]).toMatchObject({ instanceName: 'my-instance' });
    expect(fetchGroupsByParticipant.mock.calls[0][1]).toEqual({ participant: phone });
  });
});
