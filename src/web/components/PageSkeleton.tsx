interface PageSkeletonProps {
  label?: string;
}

export function PageSkeleton({ label }: PageSkeletonProps) {
  return (
    <main
      className="container-shell py-6 flex flex-col gap-5"
      aria-busy="true"
      aria-label={label ?? 'Učitavanje…'}
    >
      <div className="flex flex-col gap-2.5 pb-4 border-b border-[var(--border)]">
        <div className="h-3.5 w-28 rounded bg-[var(--surface)] animate-pulse" />
        <div className="h-7 w-2/3 max-w-md rounded bg-[var(--surface)] animate-pulse" />
        <div className="h-3.5 w-1/2 max-w-sm rounded bg-[var(--surface)] animate-pulse" />
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 pb-4 border-b border-[var(--border)]">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="flex flex-col gap-2">
            <div className="h-3 w-20 rounded bg-[var(--surface)] animate-pulse" />
            <div className="h-5 w-28 rounded bg-[var(--surface)] animate-pulse" />
          </div>
        ))}
      </div>

      <div className="flex flex-col">
        {[0, 1, 2, 3, 4].map((i) => (
          <div
            key={i}
            className="hairline-row py-3.5 flex items-center justify-between gap-4"
          >
            <div className="h-4 w-44 rounded bg-[var(--surface)] animate-pulse" />
            <div className="h-4 w-20 rounded bg-[var(--surface)] animate-pulse" />
          </div>
        ))}
      </div>

      {label && <span className="sr-only">{label}</span>}
    </main>
  );
}
