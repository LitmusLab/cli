// Telling TLS failures apart, and saying them briefly. The CLI does TLS with a run's https://
// targets, and tells the run which went wrong: the certificate (Node's codes below), or the
// connection itself (the target isn't a TLS server, say).
const CERTIFICATE_ERROR_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_UNTRUSTED', 'CERT_REJECTED',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_SIGNATURE_FAILURE',
  'CERT_REVOKED', 'INVALID_PURPOSE', 'HOSTNAME_MISMATCH', 'IP_ADDRESS_MISMATCH',
])

export function isCertificateError(err: unknown): boolean {
  return CERTIFICATE_ERROR_CODES.has((err as { code?: string } | null)?.code ?? '')
}

// A TLS failure in a few words, for a step error: a certificate error's own message ("self-signed
// certificate", "certificate has expired"), or OpenSSL's short reason ("wrong version number")
// rather than its whole error line.
export function describeTlsError(err: unknown): string {
  const e = err as { message?: string; reason?: string; code?: string } | null
  if (isCertificateError(err)) return e?.message ?? String(err)
  return e?.reason || e?.code || e?.message?.split('\n')[0] || String(err)
}
