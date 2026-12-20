export function createOfficialIncidentDraft() {
  const fields = new Map<string, unknown>();
  const listeners = new Set<() => void>();
  const generations = new Map<string, number>();
  const generationFor = (field: string) => generations.get(field.split(':', 1)[0]) ?? 0;
  return {
    fields,
    generationFor,
    set(field: string, value: unknown, generation: number) {
      if (generation !== generationFor(field)) return;
      fields.set(field, value);
      listeners.forEach((listener) => listener());
    },
    clear(slot: string) {
      generations.set(slot, (generations.get(slot) ?? 0) + 1);
      for (const field of fields.keys()) {
        if (field.startsWith(slot + ':')) fields.delete(field);
      }
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type OfficialIncidentDraft = ReturnType<typeof createOfficialIncidentDraft>;
