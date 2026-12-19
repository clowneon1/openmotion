import type { AccountSummary } from '../shared/provider-directory.ts';
import type { AccountMediaEntitlement } from '../shared/gateway.ts';

export const normalizePlan = (plan?: string) => plan?.trim().toLowerCase() || undefined;

export function planMediaEntitlement(plan?: string): AccountMediaEntitlement['mediaEntitlement'] {
  const normalized = normalizePlan(plan);
  if (normalized === 'plus' || normalized === 'pro' || normalized === 'max') return 'included';
  if (normalized === 'free' || normalized === 'go') return 'not-included';
  return 'unknown';
}

export type CatalogSnapshot = Pick<AccountMediaEntitlement, 'plan' | 'mediaEntitlement'> & {
  version: 1; identity: string; keyId?: string;
};

/** Compare verified billing with both the last read and the last successful catalogue sync. */
export function shouldRefreshCatalogForBilling(input: {
  identity: string; keyId?: string; plan: string;
  previous?: { keyId?: string; plan: string };
  hasCatalog: boolean; snapshot?: CatalogSnapshot | null; refreshing?: boolean;
}): boolean {
  if (!input.hasCatalog) return false;
  const { identity, keyId, previous, snapshot } = input;
  const plan = normalizePlan(input.plan);
  const entitlement = planMediaEntitlement(plan);
  const priorPlan = previous?.keyId === keyId ? normalizePlan(previous?.plan) : undefined;
  // Concurrent summaries for the same tier await the existing refresh while its snapshot is still old.
  if (input.refreshing && priorPlan === plan) return false;

  // Only legacy catalogues lack a snapshot. An existing but invalid snapshot needs repair on every tier.
  if (snapshot === undefined) return entitlement === 'included';
  if (priorPlan && priorPlan !== plan) return true;
  return snapshot?.version !== 1 || snapshot.identity !== identity || snapshot.keyId !== keyId ||
    snapshot.mediaEntitlement !== entitlement || typeof snapshot.plan !== 'string' || normalizePlan(snapshot.plan) !== plan;
}

/** Advisory media metadata only. Identity and server-side model enforcement remain separate. */
export function accountMediaState(account: AccountSummary): Partial<AccountMediaEntitlement> & { reason: string } {
  const signedIn = account.state === 'signed-in';
  const plan = signedIn && account.billingUnavailable === false && typeof account.plan === 'string'
    ? normalizePlan(account.plan) : undefined;
  // Missing, empty and malformed balances must not become zero through Number coercion.
  const balance = typeof account.balance === 'string' && account.balance.trim() !== '' ? Number(account.balance) : NaN;
  const hasBalance = plan !== undefined && Number.isFinite(balance) ? balance > 0 : undefined;
  // Free and Go entitle text models only; credits never unlock media models on these plans.
  const mediaEntitlement = signedIn ? planMediaEntitlement(plan) : undefined;
  const reason = !signedIn ? account.state === 'reauth-required'
    ? 'OpenDesign sign-in expired; sign in again to use your account models' : 'Sign in to use your account models'
    : mediaEntitlement === 'included' ? 'Included with your account'
    : mediaEntitlement === 'not-included' ? 'Signed in; multimodal generation requires OpenDesign Plus or above'
    : 'Signed in; model access and balance are checked when generating';
  return {
    ...(mediaEntitlement ? { mediaEntitlement } : {}),
    ...(plan ? { plan } : {}),
    ...(mediaEntitlement !== 'included' && hasBalance !== undefined ? { hasBalance } : {}),
    reason,
  };
}
