// In place of the sign-in page while the server or its database is down. It
// asks again every few seconds and opens by itself (decision 112).
export function ServerProblem({ message }: { message: string }) {
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-3 p-6">
      <h1 className="text-xl font-semibold text-ink">The system is not working right now</h1>
      <p role="alert" className="text-sm font-medium text-danger-600">
        {message}
      </p>
      <p className="text-sm text-ink">This is not about your password. This page keeps trying, and opens by itself when the system works again.</p>
    </main>
  );
}
