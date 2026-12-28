type DefinedFields<T> = {
  [Key in keyof T]?: Exclude<T[Key], undefined>;
};

/** Build a shallow patch. Missing fields stay absent even before JSON serialization. */
export function optionalFields<T extends Record<string, unknown>>(fields: T): DefinedFields<T> {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  return Object.fromEntries(entries) as DefinedFields<T>;
}
