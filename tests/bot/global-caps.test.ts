import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { member } from '../../src/copy/member';
import { PrismaCaseStore } from '../../src/store/prismaStore';
import { CHATS, createHarness, submitCase, tap, testPrisma, usingPrisma, type Harness, type Submitted } from '../helpers/harness';
import { privateText, user } from '../helpers/telegram';

const accounts = [1, 2, 3, 4].map((n) => user(7770000 + n, `Extra${n}`, `extra_${n}`));
const idea = (n: number) => ({ type: 'IDEA' as const, department: 'IT', body: `Idea ${n}`, solution: 'Fix it.', anonymous: true });
const person = (n: number) => ({ type: 'PERSON' as const, route: 'sensitive' as const, body: `Situation ${n}`, anonymous: true });

let h: Harness;
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

async function casesStored(): Promise<number> {
  const store = h.store;
  if (store instanceof PrismaCaseStore) return testPrisma().case.count();
  return (await store.listPendingCaseIds()).length;
}

describe('security: total new cases per day are capped across accounts', () => {
  beforeEach(async () => {
    h = await createHarness({ limits: { casesPerDay: 2, sensitiveCasesPerDay: 1, additionsPerDay: 2 } });
  });

  it('refuses a case from a fresh account once the daily total is reached, and posts nothing', async () => {
    await submitCase(h, accounts[0]!, idea(1));
    await submitCase(h, accounts[1]!, idea(2));
    const teamPosts = h.tg.textsTo(CHATS.team).length;

    await h.send(privateText(accounts[2]!, '/start'));
    expect(h.tg.lastTextTo(accounts[2]!.id)).toContain(member.dailyCapReached);
    expect(h.tg.textsTo(CHATS.team)).toHaveLength(teamPosts);
  });

  it('refuses a draft sent after other accounts used the last slots, and stores nothing', async () => {
    await h.send(privateText(accounts[2]!, '/start'));
    await tap(h, accounts[2]!, 'm:type:IDEA');
    await tap(h, accounts[2]!, 'm:dept:IT');
    await tap(h, accounts[2]!, 'm:id:anon');
    await tap(h, accounts[2]!, 'm:anonok');
    await h.send(privateText(accounts[2]!, 'Late idea'));
    await h.send(privateText(accounts[2]!, 'Late fix'));
    await submitCase(h, accounts[0]!, idea(1));
    await submitCase(h, accounts[1]!, idea(2));
    const before = await casesStored();
    await tap(h, accounts[2]!, 'm:send');
    expect(h.tg.textsTo(accounts[2]!.id)).toContain(member.dailyCapReached);
    expect(await casesStored()).toBe(before);
  });

  it('caps the confidential route on its own and leaves the team route open', async () => {
    await submitCase(h, accounts[0]!, person(1));
    await h.send(privateText(accounts[1]!, '/start'));
    await tap(h, accounts[1]!, 'm:type:PERSON');
    await tap(h, accounts[1]!, 'm:route:sensitive');
    await tap(h, accounts[1]!, 'm:id:anon');
    await tap(h, accounts[1]!, 'm:anonok');
    await h.send(privateText(accounts[1]!, 'Second confidential case'));
    await tap(h, accounts[1]!, 'm:send');
    expect(h.tg.textsTo(accounts[1]!.id)).toContain(member.dailyCapReached);
    await submitCase(h, accounts[2]!, idea(3));
  });

  it('accepts cases again the next Berlin day', async () => {
    await submitCase(h, accounts[0]!, idea(1));
    await submitCase(h, accounts[1]!, idea(2));
    h.now.value = new Date('2026-10-04T08:00:00.000Z');
    await submitCase(h, accounts[2]!, idea(3));
  });
});

describe('security: total details per day are capped across accounts', () => {
  beforeEach(async () => {
    h = await createHarness({ limits: { casesPerDay: 50, sensitiveCasesPerDay: 50, additionsPerDay: 2 } });
  });

  it('refuses a detail from any account once the daily total is reached', async () => {
    const results: Submitted[] = [];
    for (const who of accounts.slice(0, 3)) results.push(await submitCase(h, who, idea(who.id)));
    const add = async (i: number, text: string) => {
      await h.send(privateText(accounts[i]!, `/status ${results[i]!.key}`));
      await tap(h, accounts[i]!, 'm:detail');
      await h.send(privateText(accounts[i]!, text));
    };
    await add(0, 'First detail.');
    await add(1, 'Second detail.');
    await add(2, 'Third detail.');
    expect(h.tg.textsTo(accounts[2]!.id)).toContain(member.dailyCapReached);
    expect(h.tg.textsTo(CHATS.team).some((t) => t.includes('Third detail.'))).toBe(false);
    expect(h.tg.textsTo(CHATS.team).some((t) => t.includes('Second detail.'))).toBe(true);
  });
});
