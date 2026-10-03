import { Writable } from 'node:stream';
import { GrammyError } from 'grammy';
import { describe, expect, it } from 'vitest';
import { createLogger, errorSummary, logError } from '../../src/logger';

function capture() {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  return { lines, logger: createLogger('trace', sink) };
}

describe('logger', () => {
  it('redacts identity fields and message text as a second line of defence', () => {
    const { lines, logger } = capture();
    logger.info(
      {
        userId: 987654321987,
        chatId: 987654321987,
        username: 'probe_user',
        text: 'secret text',
        from: { id: 987654321987, first_name: 'Zebulon' },
        update: { message: { text: 'secret text' } },
        nested: { username: 'probe_user', first_name: 'Zebulon', chatId: 987654321987 },
      },
      'event',
    );
    const out = lines.join('');
    expect(out).not.toContain('987654321987');
    expect(out).not.toContain('probe_user');
    expect(out).not.toContain('Zebulon');
    expect(out).not.toContain('secret text');
    expect(out).toContain('[redacted]');
  });

  it('summarizes errors by name and code only', () => {
    const error = new GrammyError(
      'Call to sendMessage failed!',
      { ok: false, error_code: 400, description: 'Bad Request: chat 987654321987 not found' },
      'sendMessage',
      { chat_id: 987654321987, text: 'secret text' },
    );
    expect(errorSummary(error)).toEqual({ name: 'GrammyError', code: 400 });
    const { lines, logger } = capture();
    logError(logger, error, 'update_failed');
    logger.error({ err: error }, 'direct');
    const out = lines.join('');
    expect(out).toContain('GrammyError');
    expect(out).not.toContain('987654321987');
    expect(out).not.toContain('secret text');
  });

  it('keeps only safe-looking codes', () => {
    expect(errorSummary(Object.assign(new Error('x'), { code: 'P2002' }))).toEqual({ name: 'Error', code: 'P2002' });
    expect(errorSummary(Object.assign(new Error('x'), { code: 'user 987 said hi' }))).toEqual({ name: 'Error' });
    expect(errorSummary('string')).toEqual({ name: 'string' });
  });
});
