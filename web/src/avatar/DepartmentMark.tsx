import { useId } from 'react';

/** A department: an office building with a bot face over the door, drawn in the current text colour. */
export function DepartmentMark({ size = 14 }: { size?: number }) {
  const id = `dept-${useId().replace(/:/g, '')}`;
  return (
    <svg className="dept-mark" width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <defs>
        <mask id={id} maskUnits="userSpaceOnUse">
          <rect width="24" height="24" fill="white" />
          <g fill="black">
            <rect x="8.2" y="11" width="7.6" height="4.6" rx="2.3" />
            <rect x="10.4" y="18.2" width="3.2" height="4.3" rx="0.5" />
            <rect x="2.6" y="15" width="1.8" height="1.6" rx="0.3" />
            <rect x="2.6" y="18.4" width="1.8" height="1.6" rx="0.3" />
            <rect x="19.6" y="15" width="1.8" height="1.6" rx="0.3" />
            <rect x="19.6" y="18.4" width="1.8" height="1.6" rx="0.3" />
          </g>
        </mask>
      </defs>
      <g fill="currentColor" mask={`url(#${id})`}>
        <line x1="12" y1="1.6" x2="12" y2="4.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        <circle cx="12" cy="1.6" r="1.2" />
        <path d="M5 10L12 4.2L19 10Z" />
        <rect x="6" y="9.5" width="12" height="13" rx="1" />
        <rect x="1.5" y="13" width="4" height="9.5" rx="0.6" />
        <rect x="18.5" y="13" width="4" height="9.5" rx="0.6" />
      </g>
      <g fill="currentColor">
        <ellipse cx="10.6" cy="13.3" rx="0.7" ry="1.1" />
        <ellipse cx="13.4" cy="13.3" rx="0.7" ry="1.1" />
      </g>
    </svg>
  );
}
