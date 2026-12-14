/** Display the billing basis of usage priced from the native ledger. */
export function spendBasis(modes: Iterable<string>): string {
  const active = new Set(modes);
  if (!active.has('api_key')) return 'API-equivalent';
  return active.has('subscription')
    ? 'estimated at API list rates (API-key and subscription usage)'
    : 'estimated at API list rates';
}
