// SPDX-License-Identifier: MIT
export function requirePresent<T>(value: T, label: string): NonNullable<T> {
  if (value === undefined || value === null) throw new Error("Missing " + label);
  return value;
}
