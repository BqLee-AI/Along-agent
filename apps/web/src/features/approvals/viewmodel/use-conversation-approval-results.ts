'use client';

import { useCallback, useState } from 'react';
import type { DocumentApprovalDetail } from '@along/contracts';

type ApprovalError = { approvalId: string; message: string } | null;

/** The conversation owner validates identity and coordinates confirmation and resume. */
export function useConversationApprovalResults() {
  const [documentResults, setDocumentResults] = useState<Record<string, DocumentApprovalDetail>>(
    {},
  );
  const [documentError, setDocumentError] = useState<ApprovalError>(null);
  const resetApprovalResults = useCallback(() => {
    setDocumentResults({});
    setDocumentError(null);
  }, []);
  return {
    documentResults,
    setDocumentResults,
    documentError,
    setDocumentError,
    resetApprovalResults,
  };
}
