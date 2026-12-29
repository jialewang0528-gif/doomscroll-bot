/** What may be logged about an error: a code, a setting's name, or the kind of bug. Messages can quote private text. */
export function safeCode(error: unknown): string {
  if (!(error instanceof Error)) return "unexpected";
  const code = "code" in error ? String(error.code) : "";
  if (/^[A-Z0-9_]{5,40}$/.test(code)) return code;
  if (/^Missing or invalid settings: [A-Z0-9_, ]+$/.test(error.message)) return error.message;
  if (error.message === "timeout exceeded when trying to connect") return "database_connect_timeout";
  if (/^[a-z0-9_]{1,60}$/.test(error.message)) return error.message;
  return /^[A-Z][A-Za-z]{2,40}Error$/.test(error.name) ? error.name : "unexpected";
}
