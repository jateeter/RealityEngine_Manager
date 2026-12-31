/** Preserve a00debf: a bare empty/malformed registry may be transient. */
export function acceptedRegistryInstances<T>(value: T[] | undefined): T[] | null {
  return Array.isArray(value) && value.length > 0 ? value : null;
}
