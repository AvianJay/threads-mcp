import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { readConfig } from "./config.ts";
import { buildService } from "./service.ts";
import { makeMcp } from "./mcp.ts";
import { createHttpServer, log } from "./server.ts";

try {
  const stdio = process.argv.includes("--stdio");
  const config = readConfig(process.env, stdio);
  const service = buildService(config);
  if (stdio) {
    await serveStdio(() =>
      makeMcp(service.for({ key: "local-stdio" }), config.MCP_TOOL_TIMEOUT_MS),
    );
  } else {
    const { server, close } = createHttpServer(config, service);
    server.on("error", () => {
      log("error", "http_server_bind_failed");
      process.exitCode = 1;
    });
    server.listen(config.PORT, config.HOST, () =>
      log("info", "http_server_started"),
    );
    const shutdown = async () => {
      log("info", "http_server_draining");
      await close();
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  }
} catch (error) {
  if (
    error instanceof Error &&
    /^Invalid configuration fields:|^Invalid MCP_PUBLIC_URL|^MCP_PUBLIC_URL|^OAuth mode requires|^Use only one Threads|^Could not load Threads|^Enable a Threads provider/.test(
      error.message,
    )
  ) {
    process.stderr.write(
      JSON.stringify({
        level: "error",
        event: "configuration_error",
        message: error.message,
      }) + "\n",
    );
  } else {
    log("error", "startup_failed");
  }
  process.exitCode = 1;
}
