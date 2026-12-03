// Set DEBUG env var to true to enable debug logging
export function debugLog(...params: any[]) {
  if (process.env.DEBUG === 'true') {
    console.log(...params);
  }
}
