export const localSqlJsonArguments = ['db', 'query', '--local', '--output', 'json', '--agent', 'no'] as const;

export function parseLocalSqlRows(output: string): Record<string, unknown>[] {
  const rows: unknown = JSON.parse(output);
  if (!Array.isArray(rows) || !rows.every((row) => row && typeof row === 'object' && !Array.isArray(row))) {
    throw new Error('Expected a JSON array of local SQL rows.');
  }
  return rows;
}
