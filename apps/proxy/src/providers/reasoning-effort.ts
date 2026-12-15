const order = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

export function isKnownEffort(value: string): boolean {
  return order.includes(value);
}

function rank(value: string): number {
  const index = order.indexOf(value.toLowerCase());
  return index === -1 ? order.length : index;
}

// Stable sort leaves provider-specific levels in their original order at the end.
export function compareEffort(a: { value: string }, b: { value: string }): number {
  return rank(a.value) - rank(b.value);
}
