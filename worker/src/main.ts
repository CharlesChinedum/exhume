/**
 * Worker entrypoint (task 22.3). Reads the environment, starts the app, installs the signal and
 * fatal-error handlers. All logic lives in `app.ts`.
 */
import { ConfigError, formatConfigError, installProcessHandlers, start } from "./app.js";

try {
  const { app } = await start(process.env);
  installProcessHandlers(app);
} catch (error) {
  if (error instanceof ConfigError) {
    // Only the variable name and the expected format, never the value (Requirements 13.2, 19.3).
    process.stderr.write(formatConfigError(error));
  } else {
    process.stderr.write(`Startup failed: ${error instanceof Error ? error.name : "error"}\n`);
  }
  process.exit(1);
}
