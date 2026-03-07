/**
 * gshield integration tests — exercises every endpoint against a real Gmail account.
 *
 * Usage:
 *   GMAIL_ACCOUNT=you@gmail.com bun test test/integration.test.ts
 *
 * Prerequisites:
 *   - gws CLI installed: npm install -g @googleworkspace/cli
 *   - gws authenticated: gws auth login --account you@gmail.com
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { describe, test, expect, afterAll } from 'bun:test';

// --- Isolated state (must be set before importing app code) ---
const runId = Date.now();
process.env.SECURE_WRAPPER_AUDIT = path.join(os.tmpdir(), `gshield-integ-audit-${runId}.jsonl`);
process.env.SECURE_WRAPPER_REPLAY_DIR = path.join(os.tmpdir(), `gshield-integ-replay-${runId}`);
process.env.SECURE_WRAPPER_RATE = path.join(os.tmpdir(), `gshield-integ-send-${runId}.json`);
process.env.SECURE_WRAPPER_CALENDAR_RATE = path.join(os.tmpdir(), `gshield-integ-cal-${runId}.json`);

import { buildApp } from '../src/server.ts';
import { GwsProvider } from '../src/provider.ts';
import type { WrapperConfig } from '../src/types.ts';

// --- CLI args ---
const gmailAccount = process.env.GMAIL_ACCOUNT || process.argv.find((_, i, a) => a[i - 1] === '--gmail-account');
if (!gmailAccount) {
  console.error('Usage: GMAIL_ACCOUNT=you@gmail.com bun test test/integration.test.ts');
  process.exit(1);
}
const [localPart, domain] = gmailAccount.split('@');
if (!localPart || !domain) {
  console.error('Invalid email address:', gmailAccount);
  process.exit(1);
}

const testAddr = (tag: string) => `${localPart}+${tag}@${domain}`;

// --- Test config ---
const TEST_API_KEY = 'integ-test-key-' + crypto.randomBytes(8).toString('hex');
const TEST_SIGNING_KEY = crypto.randomBytes(32).toString('hex');

const cfg: WrapperConfig = {
  server: { port: 0, bind: '127.0.0.1', maxPayloadBytes: 32 * 1024, rateLimitPerMinute: 200 },
  auth: { apiKey: TEST_API_KEY, tokenSigningKey: TEST_SIGNING_KEY, previousTokenSigningKey: '', tokenTtlSeconds: 300 },
  gmail: { account: gmailAccount },
  calendar: { ids: ['primary'] },
  policy: {
    email: { maxRecentDays: 2, authHandlingMode: 'block', threadContextMode: 'full_thread' },
    calendar: { defaultThisWeek: true, maxPastDays: 0, maxFutureDays: 14, allowAttendeeEmails: true, allowLocation: true, allowMeetingUrls: false },
    calendarWrite: { enabled: true, allowedCalendarIds: [], allowAttendees: false, sendUpdates: 'none' as const, maxEventsPerHour: 50, maxEventsPerDay: 100 },
    outbound: {
      replyOnlyDefault: false,
      allowAllRecipients: false,
      allowReplyToAnyone: true,
      recipientAllowlist: [testAddr('test1'), testAddr('test2'), testAddr('otp')],
      domainAllowlist: [],
      maxSendsPerHour: 20,
      maxSendsPerDay: 50,
    },
  },
};

// --- Helpers ---

function execGws(args: string[], timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('gws', args, { maxBuffer: 10 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`gws ${args.join(' ')}: ${err.message}\n${stderr || ''}`));
      resolve(stdout);
    });
  });
}

const BASE = 'http://local';

function get(app: ReturnType<typeof buildApp>, urlPath: string, headers: Record<string, string> = {}) {
  return app.fetch(new Request(`${BASE}${urlPath}`, {
    headers: { 'x-api-key': TEST_API_KEY, ...headers },
  }));
}

function post(app: ReturnType<typeof buildApp>, urlPath: string, body: object) {
  return app.fetch(new Request(`${BASE}${urlPath}`, {
    method: 'POST',
    headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

function patch(app: ReturnType<typeof buildApp>, urlPath: string, body: object) {
  return app.fetch(new Request(`${BASE}${urlPath}`, {
    method: 'PATCH',
    headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

async function poll(fn: () => Promise<boolean>, opts: { maxMs?: number; intervalMs?: number; label?: string } = {}): Promise<void> {
  const { maxMs = 30_000, intervalMs = 3_000, label = 'poll' } = opts;
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`${label}: timed out after ${maxMs}ms`);
}

function uniqueSubject(prefix: string): string {
  const rand = crypto.randomBytes(4).toString('hex');
  return `[gshield-test] ${prefix} ${runId}-${rand}`;
}

function tomorrow10amUTC(): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 1);
  d.setUTCHours(10, 0, 0, 0);
  return d.toISOString();
}

function tomorrow11amUTC(): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 1);
  d.setUTCHours(11, 0, 0, 0);
  return d.toISOString();
}

// --- Shared state between tests ---
const state = {
  sendSubject: '',
  sendThreadId: '',
  sendMessageId: '',
  otpSubject: '',
  otpMessageId: '',
  createdEventId: '',
  allMessageIds: [] as string[],
  allEventIds: [] as string[],
};

// --- Tests ---

const app = buildApp(cfg, new GwsProvider(gmailAccount, ['primary']));

console.log(`\ngshield integration tests`);
console.log(`  Account: ${gmailAccount}`);
console.log(`  Test addresses: ${testAddr('test1')}, ${testAddr('test2')}, ${testAddr('otp')}\n`);

describe('integration', () => {

  test('13. cleanup', async () => {
    let emailsTrashed = 0;
    let eventsDeleted = 0;

    // Run cleanup calls in parallel with individual timeouts
    const emailResults = await Promise.allSettled(
      state.allMessageIds.map((id) =>
        execGws(['gmail', 'users', 'messages', 'trash', '--params', JSON.stringify({ userId: 'me', id })], 8_000)
      )
    );
    emailsTrashed = emailResults.filter((r) => r.status === 'fulfilled').length;

    const eventResults = await Promise.allSettled(
      state.allEventIds.map((id) =>
        execGws(['calendar', 'events', 'delete', '--params', JSON.stringify({ calendarId: 'primary', eventId: id })], 8_000)
      )
    );
    eventsDeleted = eventResults.filter((r) => r.status === 'fulfilled').length;

    try { fs.rmSync(process.env.SECURE_WRAPPER_AUDIT!, { force: true }); } catch {}
    try { fs.rmSync(process.env.SECURE_WRAPPER_REPLAY_DIR!, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(process.env.SECURE_WRAPPER_RATE!, { force: true }); } catch {}
    try { fs.rmSync(process.env.SECURE_WRAPPER_CALENDAR_RATE!, { force: true }); } catch {}

    console.log(`  cleanup: ${emailsTrashed} emails trashed, ${eventsDeleted} events deleted`);
  }, 30_000);

  test('1. healthcheck', async () => {
    const res = await app.fetch(new Request(`${BASE}/healthz`));
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.ok).toBe(true);
    expect(data.service).toBe('secure-wrapper-service');
  });

  test('2. auth flow (mint, use, replay blocked)', async () => {
    const mint = await app.fetch(new Request(`${BASE}/v1/auth/token`, {
      method: 'POST',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ sub: 'integration-test' }),
    }));
    expect(mint.status).toBe(200);
    const { token } = await mint.json() as any;
    expect(token).toBeTruthy();

    const ok = await app.fetch(new Request(`${BASE}/v1/calendar/events`, {
      headers: { authorization: `Bearer ${token}` },
    }));
    expect(ok.status).toBe(200);

    const replay = await app.fetch(new Request(`${BASE}/v1/calendar/events`, {
      headers: { authorization: `Bearer ${token}` },
    }));
    expect(replay.status).toBe(401);
  });

  test('3. send email', async () => {
    state.sendSubject = uniqueSubject('send');
    const res = await post(app, '/v1/email/send', {
      to: testAddr('test1'),
      subject: state.sendSubject,
      body: 'Integration test body from gshield.',
    });
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.success).toBe(true);
    expect(data.id).toBeTruthy();
    state.sendMessageId = data.id;
    state.allMessageIds.push(data.id);
  }, 30_000);

  test('4. read unread (verify sent email)', async () => {
    let foundItem: any = null;
    await poll(async () => {
      const res = await get(app, '/v1/email/unread?days=1');
      expect(res.status).toBe(200);
      const data = await res.json() as any;
      foundItem = data.items?.find((m: any) => m.subject === state.sendSubject);
      return !!foundItem;
    }, { label: 'waiting for sent email to appear in unread', maxMs: 45_000 });

    expect(foundItem).toBeTruthy();
    expect(foundItem.body).toContain('Integration test body');
    expect(foundItem.threadId).toBeTruthy();
    state.sendThreadId = foundItem.threadId;

    // Collect message IDs for cleanup
    const res = await get(app, '/v1/email/unread?days=1');
    const data = await res.json() as any;
    for (const item of data.items || []) {
      if (item.subject?.includes('[gshield-test]') && !state.allMessageIds.includes(item.id)) {
        state.allMessageIds.push(item.id);
      }
    }
  }, 60_000);

  test('5. reply to email', async () => {
    const res = await post(app, '/v1/email/reply', {
      threadId: state.sendThreadId,
      to: testAddr('test1'),
      subject: `Re: ${state.sendSubject}`,
      body: 'Reply body from gshield integration test.',
    });
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.success).toBe(true);
    expect(data.id).toBeTruthy();
    state.allMessageIds.push(data.id);
  }, 30_000);

  test('6. read unread (verify reply)', async () => {
    let found = false;
    await poll(async () => {
      const res = await get(app, '/v1/email/unread?days=1');
      const data = await res.json() as any;
      const threadMessages = (data.items || []).filter((m: any) => m.threadId === state.sendThreadId);
      found = threadMessages.some((m: any) => m.body?.includes('Reply body from gshield'));
      for (const item of data.items || []) {
        if (item.subject?.includes('[gshield-test]') && !state.allMessageIds.includes(item.id)) {
          state.allMessageIds.push(item.id);
        }
      }
      return found;
    }, { label: 'waiting for reply to appear', maxMs: 45_000 });

    expect(found).toBe(true);
  }, 60_000);

  test('7. auth-sensitive filtering', async () => {
    state.otpSubject = uniqueSubject('OTP 123456');
    const sendRes = await post(app, '/v1/email/send', {
      to: testAddr('otp'),
      subject: state.otpSubject,
      body: 'Your verification code is 789012. Do not share.',
    });
    expect(sendRes.status).toBe(200);
    const sendData = await sendRes.json() as any;
    state.otpMessageId = sendData.id;
    state.allMessageIds.push(sendData.id);

    // Wait for the email to arrive in Gmail (direct gws check)
    await poll(async () => {
      try {
        const stdout = await execGws([
          'gmail', 'users', 'messages', 'list',
          '--params', JSON.stringify({ userId: 'me', q: `subject:"${state.otpSubject}"`, maxResults: 5 }),
        ]);
        const parsed = JSON.parse(stdout.trim() || '{}');
        const msgs = parsed.messages || [];
        for (const m of msgs) {
          if (!state.allMessageIds.includes(m.id)) state.allMessageIds.push(m.id);
        }
        return msgs.length > 0;
      } catch {
        return false;
      }
    }, { label: 'waiting for OTP email to arrive (via gws)', maxMs: 45_000 });

    // Verify gshield filters it out
    const unreadRes = await get(app, '/v1/email/unread?days=1');
    expect(unreadRes.status).toBe(200);
    const unreadData = await unreadRes.json() as any;
    const otpItem = (unreadData.items || []).find((m: any) => m.subject?.includes(state.otpSubject));
    expect(otpItem).toBeUndefined();
  }, 60_000);

  test('8. calendar read', async () => {
    const res = await get(app, '/v1/calendar/events');
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(Array.isArray(data.items)).toBe(true);
    expect(data.start).toBeTruthy();
    expect(data.end).toBeTruthy();
  }, 30_000);

  test('9. calendar create', async () => {
    const summary = `gshield-integration-test-${runId}`;
    const res = await post(app, '/v1/calendar/events', {
      calendarId: 'primary',
      summary,
      start: tomorrow10amUTC(),
      end: tomorrow11amUTC(),
    });
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.success).toBe(true);
    expect(data.id).toBeTruthy();
    state.createdEventId = data.id;
    state.allEventIds.push(data.id);
  }, 30_000);

  test('10. calendar update + verify', async () => {
    const updatedSummary = `UPDATED-gshield-integration-test-${runId}`;
    const res = await patch(app, `/v1/calendar/events/${state.createdEventId}`, {
      calendarId: 'primary',
      summary: updatedSummary,
    });
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.success).toBe(true);

    // Verify via calendar read
    const start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    const end = new Date();
    end.setUTCDate(end.getUTCDate() + 3);
    end.setUTCHours(23, 59, 59, 0);
    const readRes = await get(app, `/v1/calendar/events?start=${start.toISOString()}&end=${end.toISOString()}`);
    expect(readRes.status).toBe(200);
    const readData = await readRes.json() as any;
    const updated = (readData.items || []).find((e: any) => e.id === state.createdEventId);
    expect(updated).toBeTruthy();
    expect(updated.summary).toContain('UPDATED');
  }, 30_000);

  test('11. rate limiting', async () => {
    // Reset send counter for a clean test
    fs.rmSync(process.env.SECURE_WRAPPER_RATE!, { force: true });

    const rateCfg: WrapperConfig = {
      ...cfg,
      policy: {
        ...cfg.policy,
        outbound: { ...cfg.policy.outbound, maxSendsPerHour: 2, maxSendsPerDay: 10 },
      },
    };
    const rateApp = buildApp(rateCfg, new GwsProvider(gmailAccount, ['primary']));

    const send = (n: number) => rateApp.fetch(new Request(`${BASE}/v1/email/send`, {
      method: 'POST',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ to: testAddr('test2'), subject: uniqueSubject(`rate-${n}`), body: `Rate limit test ${n}` }),
    }));

    const r1 = await send(1);
    expect(r1.status).toBe(200);
    const r1data = await r1.json() as any;
    if (r1data.id) state.allMessageIds.push(r1data.id);

    const r2 = await send(2);
    expect(r2.status).toBe(200);
    const r2data = await r2.json() as any;
    if (r2data.id) state.allMessageIds.push(r2data.id);

    const r3 = await send(3);
    expect(r3.status).toBe(429);
  }, 30_000);

  test('12. deny-by-default', async () => {
    const res = await get(app, '/v1/admin/secret');
    expect(res.status).toBe(404);
    const data = await res.json() as any;
    expect(data.error).toBe('deny-by-default');
  });

  test('14. cold email to unlisted recipient blocked', async () => {
    const res = await post(app, '/v1/email/send', {
      to: 'stranger@unknown-domain.com',
      subject: uniqueSubject('cold-email'),
      body: 'This should never be sent.',
    });
    expect(res.status).toBe(403);
    const data = await res.json() as any;
    expect(data.error).toBe('recipient_not_allowed');
  });

  test('15. reply-only mode blocks new sends', async () => {
    const replyOnlyCfg: WrapperConfig = {
      ...cfg,
      policy: {
        ...cfg.policy,
        outbound: { ...cfg.policy.outbound, replyOnlyDefault: true },
      },
    };
    const replyOnlyApp = buildApp(replyOnlyCfg, new GwsProvider(gmailAccount, ['primary']));

    const res = await replyOnlyApp.fetch(new Request(`${BASE}/v1/email/send`, {
      method: 'POST',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ to: testAddr('test1'), subject: uniqueSubject('blocked-send'), body: 'Should be blocked.' }),
    }));
    expect(res.status).toBe(403);
    const data = await res.json() as any;
    expect(data.error).toBe('reply_only_mode');
  });

  test('16. email day clamping (days=30 clamped to maxRecentDays=2)', async () => {
    const res = await get(app, '/v1/email/unread?days=30');
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.days).toBe(2);
  }, 30_000);
});
