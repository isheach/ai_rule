// AGY can finish an ACP turn with stopReason=end_turn while the only
// assistant content is an upstream diagnostic. Match the wire wrapper, not
// an incidental error number in a review or a quoted troubleshooting guide.
export function providerDiagnostic(value) {
  if(typeof value!=='string')return null;
  const wire=/^(?:⚠️?\s*)?([A-Z][A-Z_]{2,60})\s*\(code\s+([45]\d\d)\)\s*:\s*([^\n]{1,1000})$/u.exec(value.trim());
  if(!wire)return null;
  const [,status,code,message]=wire;
  if(status==='FAILED_PRECONDITION'&&/user location is not supported|unsupported (?:location|region)/i.test(message))
    return 'PROVIDER_REGION_UNAVAILABLE';
  if(code==='429')return 'PROVIDER_RATE_LIMIT';
  if(code==='401')return 'PROVIDER_AUTH_REQUIRED';
  if(code==='403')return 'PROVIDER_PERMISSION_DENIED';
  return 'PROVIDER_REMOTE_ERROR';
}
