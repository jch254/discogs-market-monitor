// Step Functions execution input, as started by monitorWorkflow.ts for one
// registered monitor.
export interface MonitorRunInput {
  username: string;
  destinationEmail: string;
  // Optional per-user Discogs personal access token, supplied at signup. Used
  // to read a private wantlist; falls back to the shared service token.
  discogsToken?: string;
}

// Where the next CheckReleases chunk resumes: wantlist page (1-based) and the
// index within that page.
export interface RunCursor {
  page: number;
  offset: number;
}

// Running totals carried across chunks, for logs and the execution output.
export interface RunTotals {
  wantlistItems: number;
  checked: number;
  skippedRecent: number;
  baselined: number;
  alerts: number;
  notFound: number;
  failed: number;
  chunks: number;
}

// State passed between CheckReleases invocations. Deliberately tiny: the
// wantlist itself is re-read page by page from Discogs, never carried in the
// execution state (that is what blew the 256 KB payload limit before).
export interface MonitorRunState extends MonitorRunInput {
  cursor?: RunCursor;
  totals?: RunTotals;
  done?: boolean;
}

// Input to the SendDigest Lambda (the full run state is passed; only these
// fields are used).
export interface SendDigestEvent {
  username: string;
  destinationEmail: string;
}
