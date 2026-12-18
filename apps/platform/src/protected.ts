// Protected accounts: the platform owner's account(s), listed by id in the PROTECTED_ACCOUNTS Worker secret
// (comma-separated; never written in the repository). A protected account can't be deleted, nor can an
// organization it owns, its 2FA can't be reset by someone else, and other members can't remove it or
// take its owner role away. Checked by the API, not only hidden in the dashboard.

export const PROTECTED = 'This account is protected by the platform.';

export function protectedIds(env: { PROTECTED_ACCOUNTS?: string }): Set<string> {
  return new Set((env.PROTECTED_ACCOUNTS ?? '').split(',').map(s => s.trim()).filter(Boolean));
}
export const isProtected = (env: { PROTECTED_ACCOUNTS?: string }, id: string) => protectedIds(env).has(id);
