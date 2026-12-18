import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canLease, fragmentInputProblems, levelOf, LEVEL_RULES, validateJob, VISIBILITY } from '../src/index.ts';

const embed = () => JSON.parse(readFileSync(join(import.meta.dirname, '..', 'examples', 'embed-minilm.job.json'), 'utf8'));

describe('privacy levels in the job spec', () => {
  it('defaults to open and keeps v0.2 jobs valid', () => {
    const j = embed();
    expect(j.privacy).toBeUndefined();
    expect(levelOf(j)).toBe('open');
    expect(validateJob(j).errors).toEqual([]);
    expect(validateJob({ ...j, privacy: 'open' }).errors).toEqual([]);
  });
  it('refuses unknown levels and a visibility that does not match', () => {
    expect(validateJob({ ...embed(), privacy: 'secret' }).ok).toBe(false);
    expect(validateJob({ ...embed(), privacy: 'private-fleet' }).errors.join()).toMatch(/org-private/);
  });
  it('open jobs still refuse private URLs; private-fleet jobs accept intranet URLs, not credentials', () => {
    const urls = { type: 'urls', urls: ['https://intranet.local/report.html'] };
    expect(validateJob({ ...embed(), source: urls }).ok).toBe(false);
    const fleet = { ...embed(), privacy: 'private-fleet', visibility: VISIBILITY['private-fleet'], source: urls, modes: ['own'] };
    expect(validateJob(fleet).errors).toEqual([]);
    expect(validateJob({ ...fleet, source: { type: 'urls', urls: ['https://me:pw@intranet.local/x'] } }).ok).toBe(false);
  });
  it('private-fleet work never goes to the market, exchange or causes', () => {
    const fleet = { ...embed(), privacy: 'private-fleet', visibility: 'org-private', source: { type: 'upload', object: 'x' } };
    for (const m of ['market', 'exchange', 'cause', 'speedrun']) expect(validateJob({ ...fleet, modes: ['own', m] }).ok).toBe(false);
  });
  it('fragmented jobs need the fragment format and uploaded inputs', () => {
    const frag = { ...embed(), privacy: 'fragmented', visibility: 'pseudonymized', source: { type: 'upload', object: 'fragments' } };
    expect(validateJob(frag).errors.join()).toMatch(/fragment: required/);
    expect(validateJob({ ...frag, fragment: { format: 'pagewatt/pseudo@1', max_chars: 400 } }).errors).toEqual([]);
    expect(validateJob({ ...frag, fragment: { format: 'pagewatt/pseudo@1', max_chars: 10 } }).ok).toBe(false);
    expect(validateJob({ ...embed(), fragment: { format: 'pagewatt/pseudo@1', max_chars: 400 } }).ok).toBe(false);
  });
  it('encrypted is reserved behind a hook', () => {
    expect(validateJob({ ...embed(), privacy: 'encrypted', visibility: 'encrypted' }).errors.join()).toMatch(/not available yet/);
    expect(typeof LEVEL_RULES.encrypted).toBe('function');
  });
});

describe('fragment input checks', () => {
  const f = { format: 'pagewatt/pseudo@1' as const, max_chars: 100 };
  it('accept pseudonymized fragments', () => {
    expect(fragmentInputProblems([{ input: '[NAME_1] wrote to [EMAIL_1] on [NUM_2].' }], f)).toEqual([]);
  });
  it('refuse long fragments, URLs and personal data left in', () => {
    expect(fragmentInputProblems([{ input: 'x'.repeat(101) }], f)).toHaveLength(1);
    expect(fragmentInputProblems([{ input: 'see https://example.org/a' }], f)).toHaveLength(1);
    expect(fragmentInputProblems([{ input: 'write to jane.doe@example.org' }], f).join()).toMatch(/email/);
  });
});

describe('lease filter', () => {
  it('private-fleet work goes only to a device proving membership of the same organization', () => {
    expect(canLease('private-fleet', { queueOrg: 'org-a', fleetOrg: 'org-a' })).toBe(true);
    expect(canLease('private-fleet', { queueOrg: 'org-a', fleetOrg: null })).toBe(false);
    expect(canLease('private-fleet', { queueOrg: 'org-a', fleetOrg: 'org-b' })).toBe(false);
    expect(canLease('private-fleet', { queueOrg: null, fleetOrg: 'org-a' })).toBe(false);
  });
  it('open and fragmented go to anyone; encrypted only to capable devices', () => {
    expect(canLease('open', { queueOrg: null, fleetOrg: null })).toBe(true);
    expect(canLease('fragmented', { queueOrg: null, fleetOrg: null })).toBe(true);
    expect(canLease('encrypted', { queueOrg: null, fleetOrg: null })).toBe(false);
  });
});
