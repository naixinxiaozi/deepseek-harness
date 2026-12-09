/** Native enterprise sign-in outcome safe to return across the desktop RPC. */
export type EnterpriseSignInResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'invalid-credentials' | 'network' | 'protocol' | 'expired' | 'unknown' }
