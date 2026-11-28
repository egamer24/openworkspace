import { Button } from "../components/ui/button";

export function AdminQueryError({
  message,
  query,
}: {
  message: string;
  query: { isFetching: boolean; refetch: () => void };
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 py-2" role="alert">
      <p className="text-destructive text-sm">{message}</p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={query.isFetching}
        onClick={() => query.refetch()}
      >
        Retry
      </Button>
    </div>
  );
}
