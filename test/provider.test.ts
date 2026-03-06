import test from 'node:test';
import assert from 'node:assert/strict';
import { GwsProvider } from '../src/provider.ts';

// Helper: build a GmailMessage JSON response
function gmailMsg(id: string, threadId: string, opts: { from?: string; to?: string; subject?: string; body?: string; snippet?: string } = {}) {
  return JSON.stringify({
    id,
    threadId,
    snippet: opts.snippet || 'snippet text',
    internalDate: '1700000000000',
    payload: {
      headers: [
        { name: 'From', value: opts.from || 'sender@example.com' },
        { name: 'To', value: opts.to || 'me@example.com' },
        { name: 'Subject', value: opts.subject || 'Test subject' },
      ],
      body: { data: Buffer.from(opts.body || 'Hello world').toString('base64url') },
    },
  });
}

function gmailMsgMultipart(id: string, threadId: string, plainBody: string) {
  return JSON.stringify({
    id,
    threadId,
    snippet: 'multipart snippet',
    internalDate: '1700000000000',
    payload: {
      headers: [
        { name: 'From', value: 'sender@example.com' },
        { name: 'To', value: 'me@example.com' },
        { name: 'Subject', value: 'Multipart' },
      ],
      body: { size: 0 },
      parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from(plainBody).toString('base64url') } },
        { mimeType: 'text/html', body: { data: Buffer.from('<b>html</b>').toString('base64url') } },
      ],
    },
  });
}

function mockExec(responses: Array<string | Error>): { exec: (cmd: string, args: string[]) => Promise<string>; calls: Array<{ cmd: string; args: string[] }> } {
  let i = 0;
  const calls: Array<{ cmd: string; args: string[] }> = [];
  return {
    calls,
    exec: async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (i >= responses.length) throw new Error(`mockExec: unexpected call #${i} (only ${responses.length} responses configured)`);
      const resp = responses[i++];
      if (resp instanceof Error) throw resp;
      return resp;
    },
  };
}

test('getUnreadEmails returns emails from N+1 fetch pattern', async () => {
  const listResponse = JSON.stringify({ messages: [{ id: 'msg1' }, { id: 'msg2' }] });
  const msg1Response = gmailMsg('msg1', 'thread1', { from: 'alice@example.com', subject: 'Hello', body: 'Body one' });
  const msg2Response = gmailMsg('msg2', 'thread2', { from: 'bob@example.com', subject: 'World', body: 'Body two' });

  const m = mockExec([listResponse, msg1Response, msg2Response]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  const emails = await provider.getUnreadEmails(2);

  assert.equal(emails.length, 2);
  assert.equal(emails[0].id, 'msg1');
  assert.equal(emails[0].from, 'alice@example.com');
  assert.equal(emails[0].subject, 'Hello');
  assert.equal(emails[0].body, 'Body one');
  assert.equal(emails[1].id, 'msg2');
  assert.equal(emails[1].from, 'bob@example.com');
});

test('getUnreadEmails handles empty messages list', async () => {
  const m = mockExec([JSON.stringify({})]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  const emails = await provider.getUnreadEmails(2);
  assert.equal(emails.length, 0);
});

test('getUnreadEmails survives partial fetch failures (allSettled)', async () => {
  const listResponse = JSON.stringify({ messages: [{ id: 'msg1' }, { id: 'msg2' }] });
  const msg1Response = gmailMsg('msg1', 'thread1');

  const m = mockExec([listResponse, msg1Response, new Error('network error')]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  const emails = await provider.getUnreadEmails(2);

  assert.equal(emails.length, 1);
  assert.equal(emails[0].id, 'msg1');
});

test('getUnreadEmails decodes multipart message (text/plain preferred)', async () => {
  const listResponse = JSON.stringify({ messages: [{ id: 'msg1' }] });
  const msg1Response = gmailMsgMultipart('msg1', 'thread1', 'Plain text body');

  const m = mockExec([listResponse, msg1Response]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  const emails = await provider.getUnreadEmails(2);

  assert.equal(emails.length, 1);
  assert.equal(emails[0].body, 'Plain text body');
});

test('sendReply constructs RFC 2822 with In-Reply-To and threadId', async () => {
  const m = mockExec([JSON.stringify({ id: 'sent-1' })]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  const result = await provider.sendReply({
    threadId: 'thread-123',
    to: 'alice@example.com',
    subject: 'Re: Hello',
    body: 'Thanks!',
  });

  assert.equal(result.id, 'sent-1');

  const args = m.calls[0].args;
  assert.equal(args[0], '--account');
  assert.equal(args[1], 'test@gmail.com');
  assert.equal(args[2], 'gmail');
  assert.equal(args[3], 'users');
  assert.equal(args[4], 'messages');
  assert.equal(args[5], 'send');

  // Verify --json includes threadId
  const jsonIdx = args.indexOf('--json');
  const jsonBody = JSON.parse(args[jsonIdx + 1]);
  assert.equal(jsonBody.threadId, 'thread-123');
  assert.ok(jsonBody.raw, 'raw field should exist');

  // Decode and verify RFC 2822 structure
  const rawDecoded = Buffer.from(jsonBody.raw, 'base64url').toString('utf-8');
  assert.ok(rawDecoded.includes('To: alice@example.com'));
  assert.ok(rawDecoded.includes('Subject: Re: Hello'));
  assert.ok(rawDecoded.includes('MIME-Version: 1.0'));
  assert.ok(rawDecoded.includes('In-Reply-To: thread-123'));
  assert.ok(rawDecoded.includes('References: thread-123'));
  assert.ok(rawDecoded.includes('Thanks!'));
  assert.ok(rawDecoded.includes('\r\n'));
});

test('sendNew constructs RFC 2822 without threadId', async () => {
  const m = mockExec([JSON.stringify({ id: 'sent-2' })]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  const result = await provider.sendNew({
    to: 'bob@example.com',
    subject: 'New message',
    body: 'Hi Bob',
  });

  assert.equal(result.id, 'sent-2');

  const args = m.calls[0].args;
  const jsonIdx = args.indexOf('--json');
  const jsonBody = JSON.parse(args[jsonIdx + 1]);
  assert.equal(jsonBody.threadId, undefined, 'threadId should not be present for new emails');
  assert.ok(jsonBody.raw);

  const rawDecoded = Buffer.from(jsonBody.raw, 'base64url').toString('utf-8');
  assert.ok(rawDecoded.includes('To: bob@example.com'));
  assert.ok(rawDecoded.includes('Subject: New message'));
  assert.ok(!rawDecoded.includes('In-Reply-To'));
  assert.ok(!rawDecoded.includes('References'));
});

test('getCalendarEvents passes correct --params', async () => {
  const m = mockExec([JSON.stringify({ items: [{ id: 'ev1', summary: 'Meeting' }] })]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  const events = await provider.getCalendarEvents('2026-01-01T00:00:00Z', '2026-01-07T23:59:59Z');

  assert.equal(events.length, 1);
  assert.equal(events[0].id, 'ev1');

  const args = m.calls[0].args;
  const paramsIdx = args.indexOf('--params');
  const params = JSON.parse(args[paramsIdx + 1]);
  assert.equal(params.calendarId, 'primary');
  assert.equal(params.timeMin, '2026-01-01T00:00:00Z');
  assert.equal(params.timeMax, '2026-01-07T23:59:59Z');
});

test('createEvent passes --params and --json correctly', async () => {
  const m = mockExec([JSON.stringify({ id: 'new-ev' })]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  const result = await provider.createEvent({
    calendarId: 'primary',
    summary: 'Standup',
    start: '2026-01-15T10:00:00Z',
    end: '2026-01-15T10:30:00Z',
    attendees: ['a@example.com'],
    location: 'Room 1',
    sendUpdates: 'all',
  });

  assert.equal(result.id, 'new-ev');

  const args = m.calls[0].args;
  const paramsIdx = args.indexOf('--params');
  const params = JSON.parse(args[paramsIdx + 1]);
  assert.equal(params.calendarId, 'primary');
  assert.equal(params.sendUpdates, 'all');

  const jsonIdx = args.indexOf('--json');
  const body = JSON.parse(args[jsonIdx + 1]);
  assert.equal(body.summary, 'Standup');
  assert.deepEqual(body.start, { dateTime: '2026-01-15T10:00:00Z' });
  assert.deepEqual(body.attendees, [{ email: 'a@example.com' }]);
  assert.equal(body.location, 'Room 1');
});

test('updateEvent with addAttendees fetches then patches with deduplication', async () => {
  const existingEvent = JSON.stringify({
    id: 'ev1',
    attendees: [{ email: 'existing@example.com' }],
  });

  const m = mockExec([existingEvent, JSON.stringify({ id: 'ev1' })]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  const result = await provider.updateEvent({
    calendarId: 'primary',
    eventId: 'ev1',
    addAttendees: ['existing@example.com', 'new@example.com'],
    sendUpdates: 'none',
  });

  assert.equal(result.id, 'ev1');
  assert.equal(m.calls.length, 2);

  // First call should be GET (events get)
  assert.ok(m.calls[0].args.includes('get'));

  // Second call should be PATCH (events patch) with merged attendees
  assert.ok(m.calls[1].args.includes('patch'));
  const jsonIdx = m.calls[1].args.indexOf('--json');
  const patchBody = JSON.parse(m.calls[1].args[jsonIdx + 1]);
  assert.equal(patchBody.attendees.length, 2);
  const emails = patchBody.attendees.map((a: { email: string }) => a.email);
  assert.ok(emails.includes('existing@example.com'));
  assert.ok(emails.includes('new@example.com'));
});

test('updateEvent without addAttendees skips the GET call', async () => {
  const m = mockExec([JSON.stringify({ id: 'ev1' })]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  await provider.updateEvent({
    calendarId: 'primary',
    eventId: 'ev1',
    summary: 'Updated title',
  });

  assert.equal(m.calls.length, 1); // Only PATCH, no GET
});

test('buildRaw strips CRLF injection from header values', async () => {
  const m = mockExec([JSON.stringify({ id: 'sent-3' })]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  const result = await provider.sendReply({
    threadId: 'thread-1',
    to: 'alice@example.com\r\nBcc: evil@attacker.com',
    subject: 'Safe\nsubject',
    body: 'body',
  });

  assert.equal(result.id, 'sent-3');
  const args = m.calls[0].args;
  const jsonIdx = args.indexOf('--json');
  const jsonBody = JSON.parse(args[jsonIdx + 1]);
  const rawDecoded = Buffer.from(jsonBody.raw, 'base64url').toString('utf-8');
  // CRLF stripped — "Bcc:" is now part of the To value, not a separate header line
  assert.ok(!rawDecoded.includes('\r\nBcc:'), 'injected Bcc header line must not exist');
  assert.ok(rawDecoded.includes('To: alice@example.comBcc: evil@attacker.com'), 'CRLF removed, values concatenated');
});

test('getUnreadEmails skips messages with malformed JSON', async () => {
  const listResponse = JSON.stringify({ messages: [{ id: 'msg1' }, { id: 'msg2' }] });
  const msg1Response = gmailMsg('msg1', 'thread1');
  const msg2Response = 'not valid json {{{';

  const m = mockExec([listResponse, msg1Response, msg2Response]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  const emails = await provider.getUnreadEmails(2);

  assert.equal(emails.length, 1);
  assert.equal(emails[0].id, 'msg1');
});

test('getCalendarEvents survives partial calendar fetch failures', async () => {
  const cal1Response = JSON.stringify({ items: [{ id: 'ev1', summary: 'Meeting' }] });

  const m = mockExec([cal1Response, new Error('calendar not found')]);
  const provider = new GwsProvider('test@gmail.com', ['cal1', 'cal2'], m.exec);
  const events = await provider.getCalendarEvents('2026-01-01T00:00:00Z', '2026-01-07T23:59:59Z');

  assert.equal(events.length, 1);
  assert.equal(events[0].id, 'ev1');
});

test('sendReply throws when response has no id', async () => {
  const m = mockExec([JSON.stringify({})]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  await assert.rejects(
    () => provider.sendReply({ threadId: 't1', to: 'a@b.com', subject: 's', body: 'b' }),
    { message: 'sendReply: no id in response' },
  );
});

test('createEvent throws when response has no id', async () => {
  const m = mockExec([JSON.stringify({})]);
  const provider = new GwsProvider('test@gmail.com', ['primary'], m.exec);
  await assert.rejects(
    () => provider.createEvent({ calendarId: 'primary', summary: 'x', start: 's', end: 'e' }),
    { message: 'createEvent: no id in response' },
  );
});
