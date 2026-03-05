import { execFile } from 'node:child_process';
import type { CalendarEvent, EmailItem } from './types.ts';

function execFileAsync(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${err.message}: ${stderr || ''}`));
      resolve(stdout);
    });
  });
}

function looksLikeCalendarEvent(v: any): v is CalendarEvent {
  return !!v && typeof v === 'object' && typeof v.id === 'string';
}

function parseCalendarOutput(stdout: string): CalendarEvent[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    const arr = Array.isArray(parsed) ? parsed : (parsed.items || []);
    return Array.isArray(arr) ? arr.filter(looksLikeCalendarEvent) : [];
  } catch {
    return [];
  }
}

type GmailHeader = { name: string; value: string };
type GmailBody = { size?: number; data?: string };
type GmailPart = { mimeType?: string; body?: GmailBody; parts?: GmailPart[] };
type GmailMessage = {
  id: string;
  threadId: string;
  snippet?: string;
  internalDate?: string;
  payload?: GmailPart & { headers?: GmailHeader[] };
};

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\0]/g, '');
}

function buildRaw(to: string, subject: string, body: string, inReplyTo?: string): string {
  const safeTo = sanitizeHeaderValue(to);
  const safeSubject = sanitizeHeaderValue(subject);
  const safeReplyTo = inReplyTo ? sanitizeHeaderValue(inReplyTo) : undefined;
  return [
    `To: ${safeTo}`,
    `Subject: ${safeSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    ...(safeReplyTo ? [`In-Reply-To: ${safeReplyTo}`, `References: ${safeReplyTo}`] : []),
    '',
    body,
  ].join('\r\n');
}

function getHeader(headers: GmailHeader[] | undefined, name: string): string | undefined {
  return headers?.find(h => h.name.toLowerCase() === name)?.value;
}

export interface Provider {
  getUnreadEmails(days: number): Promise<EmailItem[]>;
  getCalendarEvents(timeMin: string, timeMax: string, calendarIds?: string[]): Promise<CalendarEvent[]>;
  sendReply(input: { threadId: string; to: string; subject: string; body: string }): Promise<{ id: string }>;
  sendNew(input: { to: string; subject: string; body: string }): Promise<{ id: string }>;
  createEvent(input: {
    calendarId: string; summary: string;
    start: string; end: string;
    attendees?: string[]; location?: string;
    sendUpdates?: string;
  }): Promise<{ id: string }>;
  updateEvent(input: {
    calendarId: string; eventId: string;
    summary?: string; start?: string; end?: string;
    addAttendees?: string[]; location?: string;
    sendUpdates?: string;
  }): Promise<{ id: string }>;
}

export class GwsProvider implements Provider {
  constructor(
    private account: string,
    private calendarIds: string[],
    private exec: (cmd: string, args: string[]) => Promise<string> = execFileAsync,
  ) {}

  async getUnreadEmails(days: number): Promise<EmailItem[]> {
    const listStdout = await this.exec('gws', [
      '--account', this.account,
      'gmail', 'users', 'messages', 'list',
      '--params', JSON.stringify({ userId: 'me', q: `in:inbox is:unread newer_than:${days}d`, maxResults: 50 }),
    ]);
    const listParsed = JSON.parse(listStdout.trim() || '{}');
    const stubs: Array<{ id: string }> = listParsed.messages ?? [];
    if (stubs.length === 0) return [];

    const results = await Promise.allSettled(
      stubs.map((stub) =>
        this.exec('gws', [
          '--account', this.account,
          'gmail', 'users', 'messages', 'get',
          '--params', JSON.stringify({ userId: 'me', id: stub.id, format: 'full' }),
        ])
      )
    );

    const emails: EmailItem[] = [];
    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      let msg: GmailMessage;
      try { msg = JSON.parse(r.value.trim()); } catch { continue; }

      const headers = msg.payload?.headers;
      let bodyText = '';
      const payloadData = msg.payload?.body?.data;
      if (payloadData) {
        bodyText = Buffer.from(payloadData, 'base64url').toString('utf-8');
      } else if (msg.payload?.parts) {
        const plainPart = msg.payload.parts.find(p => p.mimeType === 'text/plain');
        const htmlPart = msg.payload.parts.find(p => p.mimeType === 'text/html');
        const part = plainPart || htmlPart;
        if (part?.body?.data) {
          bodyText = Buffer.from(part.body.data, 'base64url').toString('utf-8');
        }
      }

      emails.push({
        id: msg.id,
        threadId: msg.threadId,
        from: getHeader(headers, 'from'),
        to: getHeader(headers, 'to'),
        subject: getHeader(headers, 'subject'),
        snippet: msg.snippet,
        body: bodyText,
        internalDate: msg.internalDate,
      });
    }
    return emails;
  }

  async getCalendarEvents(timeMin: string, timeMax: string, calendarIds?: string[]): Promise<CalendarEvent[]> {
    const ids = (calendarIds && calendarIds.length > 0 ? calendarIds : this.calendarIds).filter(Boolean);
    const uniqueIds = [...new Set(ids)];
    const results = await Promise.allSettled(uniqueIds.map(async (calendarId) => {
      const stdout = await this.exec('gws', [
        '--account', this.account,
        'calendar', 'events', 'list',
        '--params', JSON.stringify({ calendarId, timeMin, timeMax }),
      ]);
      return parseCalendarOutput(stdout);
    }));
    return results
      .filter((r): r is PromiseFulfilledResult<CalendarEvent[]> => r.status === 'fulfilled')
      .flatMap(r => r.value);
  }

  async sendReply(input: { threadId: string; to: string; subject: string; body: string }): Promise<{ id: string }> {
    const raw = Buffer.from(buildRaw(input.to, input.subject, input.body, input.threadId)).toString('base64url');
    const stdout = await this.exec('gws', [
      '--account', this.account,
      'gmail', 'users', 'messages', 'send',
      '--params', JSON.stringify({ userId: 'me' }),
      '--json', JSON.stringify({ raw, threadId: input.threadId }),
    ]);
    const parsed = JSON.parse(stdout.trim() || '{}');
    if (!parsed.id) throw new Error('sendReply: no id in response');
    return { id: parsed.id };
  }

  async sendNew(input: { to: string; subject: string; body: string }): Promise<{ id: string }> {
    const raw = Buffer.from(buildRaw(input.to, input.subject, input.body)).toString('base64url');
    const stdout = await this.exec('gws', [
      '--account', this.account,
      'gmail', 'users', 'messages', 'send',
      '--params', JSON.stringify({ userId: 'me' }),
      '--json', JSON.stringify({ raw }),
    ]);
    const parsed = JSON.parse(stdout.trim() || '{}');
    if (!parsed.id) throw new Error('sendNew: no id in response');
    return { id: parsed.id };
  }

  async createEvent(input: {
    calendarId: string; summary: string;
    start: string; end: string;
    attendees?: string[]; location?: string;
    sendUpdates?: string;
  }): Promise<{ id: string }> {
    const params: Record<string, string> = { calendarId: input.calendarId };
    if (input.sendUpdates) params.sendUpdates = input.sendUpdates;
    const body: Record<string, unknown> = {
      summary: input.summary,
      start: { dateTime: input.start },
      end: { dateTime: input.end },
    };
    if (input.attendees?.length) body.attendees = input.attendees.map(email => ({ email }));
    if (input.location) body.location = input.location;
    const stdout = await this.exec('gws', [
      '--account', this.account,
      'calendar', 'events', 'insert',
      '--params', JSON.stringify(params),
      '--json', JSON.stringify(body),
    ]);
    const parsed = JSON.parse(stdout.trim() || '{}');
    if (!parsed.id) throw new Error('createEvent: no id in response');
    return { id: parsed.id };
  }

  async updateEvent(input: {
    calendarId: string; eventId: string;
    summary?: string; start?: string; end?: string;
    addAttendees?: string[]; location?: string;
    sendUpdates?: string;
  }): Promise<{ id: string }> {
    const patchBody: Record<string, unknown> = {};
    if (input.summary) patchBody.summary = input.summary;
    if (input.start) patchBody.start = { dateTime: input.start };
    if (input.end) patchBody.end = { dateTime: input.end };
    if (input.location) patchBody.location = input.location;

    if (input.addAttendees?.length) {
      // Read-modify-write: fetch existing event, merge attendees, then patch.
      // No ETag support — concurrent updates can lose attendees.
      // Acceptable for single-agent proxy use case.
      const getStdout = await this.exec('gws', [
        '--account', this.account,
        'calendar', 'events', 'get',
        '--params', JSON.stringify({ calendarId: input.calendarId, eventId: input.eventId }),
      ]);
      const existing = JSON.parse(getStdout.trim() || '{}');
      const existingEmails = new Set(
        (existing.attendees || []).map((a: { email?: string }) => a.email?.toLowerCase())
      );
      const merged = [
        ...(existing.attendees || []),
        ...input.addAttendees
          .filter(email => !existingEmails.has(email.toLowerCase()))
          .map(email => ({ email })),
      ];
      patchBody.attendees = merged;
    }

    const params: Record<string, string> = { calendarId: input.calendarId, eventId: input.eventId };
    if (input.sendUpdates) params.sendUpdates = input.sendUpdates;
    const stdout = await this.exec('gws', [
      '--account', this.account,
      'calendar', 'events', 'patch',
      '--params', JSON.stringify(params),
      '--json', JSON.stringify(patchBody),
    ]);
    const parsed = JSON.parse(stdout.trim() || '{}');
    if (!parsed.id) throw new Error('updateEvent: no id in response');
    return { id: parsed.id };
  }
}

export class MockProvider implements Provider {
  constructor(private seed: { emails?: EmailItem[]; events?: CalendarEvent[] } = {}) {}
  async getUnreadEmails(_days: number): Promise<EmailItem[]> { return this.seed.emails || []; }
  async getCalendarEvents(_timeMin: string, _timeMax: string, _calendarIds?: string[]): Promise<CalendarEvent[]> { return this.seed.events || []; }
  async sendReply(_input: { threadId: string; to: string; subject: string; body: string }): Promise<{ id: string }> { return { id: 'reply-mock' }; }
  async sendNew(_input: { to: string; subject: string; body: string }): Promise<{ id: string }> { return { id: 'send-mock' }; }
  async createEvent(_input: { calendarId: string; summary: string; start: string; end: string; attendees?: string[]; location?: string; sendUpdates?: string }): Promise<{ id: string }> { return { id: 'event-mock' }; }
  async updateEvent(_input: { calendarId: string; eventId: string; summary?: string; start?: string; end?: string; addAttendees?: string[]; location?: string; sendUpdates?: string }): Promise<{ id: string }> { return { id: _input.eventId || 'update-mock' }; }
}
