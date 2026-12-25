import AsyncStorage from '@react-native-async-storage/async-storage';
import type { BarangayOption } from './barangays';

const directoryKey = 'disasterlink.directory.v1';
const accessKey = (owner: string) => 'disasterlink.intake.v1.' + owner;
const lifetime = 12 * 60 * 60 * 1000;

function fresh(time: unknown): boolean {
  if (typeof time !== 'number') return false;
  const age = Date.now() - time;
  return age >= 0 && age < lifetime;
}

function validDirectory(rows: unknown): rows is BarangayOption[] {
  if (!Array.isArray(rows) || !rows.length || rows.length > 1000) return false;
  const ids = new Set<string>();
  for (const row of rows) {
    if (typeof row?.id !== 'string' || !/^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(row.id) ||
      typeof row.name !== 'string' || !row.name.trim() || row.name.length > 160 || ids.has(row.id)) return false;
    ids.add(row.id);
  }
  return true;
}

export async function rememberDirectory(rows: BarangayOption[]) {
  if (!validDirectory(rows)) return;
  await AsyncStorage.setItem(directoryKey, JSON.stringify({
    version: 1, at: Date.now(), rows: rows.map(({ id, name }) => ({ id, name })),
  }));
}

// A failed revocation write must still deny this process access to stale data.
const deniedOwners = new Set<string>();

export async function rememberResident(owner: string, allowed: boolean) {
  if (!allowed) deniedOwners.add(owner);
  await AsyncStorage.setItem(accessKey(owner), JSON.stringify({ version: 1, owner, at: allowed ? Date.now() : null }));
  deniedOwners.delete(owner);
}

// This snapshot only enables the local form. Never use it for a portal or upload.
export async function draftDirectory(owner: string): Promise<BarangayOption[] | null> {
  try {
    const [access, directory] = await Promise.all([
      AsyncStorage.getItem(accessKey(owner)), AsyncStorage.getItem(directoryKey),
    ]);
    const proof = JSON.parse(access ?? 'null');
    const snapshot = JSON.parse(directory ?? 'null');
    if (!owner || deniedOwners.has(owner) || proof?.version !== 1 || proof.owner !== owner || !fresh(proof.at) ||
      snapshot?.version !== 1 || !fresh(snapshot.at) || !validDirectory(snapshot.rows)) return null;
    return snapshot.rows.map(({ id, name }: BarangayOption) => ({ id, name }));
  } catch {
    return null;
  }
}
