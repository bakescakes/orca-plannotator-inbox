import type { ReactNode } from 'react';
import { isInboxOwnFace } from '@plannotator/core/inbox-types';
import { useAgentFace } from '../agents/agentFaces';
import { ownIconSrc } from '../agents/ownIcons';
import { useImageRetry } from '../agents/useImageRetry';

export function OrcaRowAvatar({ session, size, fallback }: { session: string; size: 24 | 30; fallback: ReactNode }) {
  const face = useAgentFace(session);
  if (!isInboxOwnFace(face)) return fallback;
  return <OrcaRowPicture key={face} face={face} size={size} fallback={fallback} />;
}

function OrcaRowPicture({ face, size, fallback }: { face: string; size: 24 | 30; fallback: ReactNode }) {
  const [failed, fail] = useImageRetry();
  if (failed) return fallback;
  return (
    <span className="ib-lm" data-size={size} data-face="" data-pic="">
      <img src={ownIconSrc(face, true)} alt="" draggable={false} decoding="async" onError={fail} />
    </span>
  );
}
