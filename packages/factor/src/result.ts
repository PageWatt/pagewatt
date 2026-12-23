// The result line that GIMPS servers take for trial factoring (worktype "TF"), in the JSON format of the
// existing GPU programs. Its checksum guards the message, not the computation: a CRC-32 (the common
// polynomial 0xEDB88320) of the fields joined by ";" in a fixed order, as an 8-digit uppercase hex number.
// The test checks this against result lines published by GIMPS participants. The program name is always
// PageWatt's own: results are never reported under another program's name.

export interface TfResult {
  exponent: number;
  bitlo: number;
  bithi: number;
  /** Factors found, as decimal strings (sorted ascending in the line). Empty: no factor. */
  factors: string[];
  /** Every class of the bit range was tested. */
  rangecomplete: boolean;
  program: { name: string; version: string; kernel: string; details?: string };
  /** UTC, "YYYY-MM-DD HH:MM:SS". */
  timestamp: string;
  user?: string;
  computer?: string;
  aid?: string;
  os: { os: string; architecture: string };
}

/** CRC-32 of an ASCII string. */
export function crc32(text: string): number {
  let c = 0xffffffff;
  for (let i = 0; i < text.length; i++) {
    c ^= text.charCodeAt(i) & 0xff;
    for (let b = 0; b < 8; b++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function utcTimestamp(d: Date): string {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** One JSON result line, with the checksum (version 1). */
export function tfResultLine(r: TfResult): string {
  const factors = [...r.factors].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  const p = r.program, details = p.details ?? '';
  const sum = crc32([r.exponent, 'TF', factors.join(','), '', r.bitlo, r.bithi, r.rangecomplete ? 1 : 0, '', '', p.name, p.version, p.kernel, details,
    r.os.os, r.os.architecture, r.timestamp].join(';'));
  const q = JSON.stringify;
  return `{"exponent":${r.exponent}, "worktype":"TF", "status":"${factors.length ? 'F' : 'NF'}", "bitlo":${r.bitlo}, "bithi":${r.bithi}, "rangecomplete":${r.rangecomplete}`
    + (factors.length ? `, "factors":[${factors.map(f => q(f)).join(',')}]` : '')
    + `, "program":{"name":${q(p.name)}, "version":${q(p.version)}, "kernel":${q(p.kernel)}${p.details !== undefined ? `, "details":${q(p.details)}` : ''}}`
    + `, "timestamp":${q(r.timestamp)}` + (r.user ? `, "user":${q(r.user)}` : '') + (r.computer ? `, "computer":${q(r.computer)}` : '') + (r.aid ? `, "aid":${q(r.aid)}` : '')
    + `, "os":{"os": ${q(r.os.os)}, "architecture": ${q(r.os.architecture)}}`
    + `, "checksum":{"version":1, "checksum":"${sum.toString(16).toUpperCase().padStart(8, '0')}"}}`;
}
