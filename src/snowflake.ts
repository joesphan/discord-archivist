// Discord snowflakes are 64-bit integers serialized as decimal strings.
// String comparison is wrong when lengths differ; always compare as BigInt.
export function idGt(a: string, b: string): boolean {
  try {
    return BigInt(a) > BigInt(b);
  } catch {
    return a > b;
  }
}

export function idGte(a: string, b: string): boolean {
  try {
    return BigInt(a) >= BigInt(b);
  } catch {
    return a >= b;
  }
}

export function maxId(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return idGte(a, b) ? a : b;
}

export function minId(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return idGt(a, b) ? b : a;
}
