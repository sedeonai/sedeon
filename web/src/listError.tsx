import React from 'react';
import { Alert } from 'antd';
import { ApiError } from './auth';
import { uiTokens } from './theme';

export function isForbidden(e: unknown): boolean {
  return e instanceof ApiError && e.status === 403;
}

/** A 4xx gets the same answer when asked again — do not retry, so missing permission does not look like 'loading'. */
export function retryUnlessClientError(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
  return failureCount < 3;
}

/** Leaving the empty-list wording would read as 'none' to a token without permission — a 403 shows the missing permission the server named, as is. */
export function ListError({ error, noun, compact }: { error: unknown; noun: string; compact?: boolean }) {
  const detail = error instanceof Error ? error.message : String(error);
  const forbidden = isForbidden(error);
  const title = forbidden ? `No permission to view ${noun}` : `Could not load ${noun}`;
  if (compact) {
    return (
      <span style={{ fontSize: 13, color: forbidden ? uiTokens.warning : uiTokens.danger }}>
        {title} — {detail}
      </span>
    );
  }
  return <Alert type={forbidden ? 'warning' : 'error'} showIcon message={title} description={detail} style={{ textAlign: 'left' }} />;
}

export function emptyOr(error: unknown, noun: string, empty: React.ReactNode): React.ReactNode {
  return error ? <ListError error={error} noun={noun} /> : empty;
}
