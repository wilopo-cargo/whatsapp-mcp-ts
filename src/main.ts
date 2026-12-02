import { pino } from "pino";
import { initializeDatabase } from "./database.ts";
import { startWhatsAppConnection } from "./whatsapp.ts";
import { startMcpServer, startHttpMcpServer } from "./mcp.ts";

// HTTP mode runs as a server (Docker): log to stdout so `docker logs` shows it.
const httpPort = Number(process.env.MCP_HTTP_PORT) || 0;

const waLogger = pino(
  {
    level: process.env.LOG_LEVEL || "info",
    timestamp: pino.stdTimeFunctions.isoTime,
  },
  pino.destination(httpPort ? 1 : "./wa-logs.txt")
);

const mcpLogger = pino(
  {
    level: process.env.LOG_LEVEL || "info",
    timestamp: pino.stdTimeFunctions.isoTime,
  },
  pino.destination(httpPort ? 1 : "./mcp-logs.txt")
);

async function main() {
  mcpLogger.info("Starting WhatsApp MCP Server...");

  try {
    if (httpPort && !process.env.MCP_AUTH_TOKEN) {
      throw new Error("MCP_AUTH_TOKEN is required when MCP_HTTP_PORT is set.");
    }
    mcpLogger.info("Initializing database...");
    initializeDatabase();
    mcpLogger.info("Database initialized successfully.");

    mcpLogger.info("Attempting to connect to WhatsApp...");
    await startWhatsAppConnection(waLogger);
    mcpLogger.info("WhatsApp connection process initiated.");
  } catch (error: any) {
    mcpLogger.fatal(
      { err: error },
      "Failed during initialization or WhatsApp connection attempt"
    );

    process.exit(1);
  }

  try {
    mcpLogger.info("Starting MCP server...");
    if (httpPort) {
      startHttpMcpServer(httpPort, process.env.MCP_AUTH_TOKEN!, mcpLogger, waLogger);
    } else {
      await startMcpServer(mcpLogger, waLogger);
    }
    mcpLogger.info("MCP Server started and listening.");
  } catch (error: any) {
    mcpLogger.fatal({ err: error }, "Failed to start MCP server");
    process.exit(1);
  }

  mcpLogger.info("Application setup complete. Running...");
}

async function shutdown(signal: string) {
  mcpLogger.info(`Received ${signal}. Shutting down gracefully...`);

  waLogger.flush();
  mcpLogger.flush();

  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

main().catch((error) => {
  mcpLogger.fatal({ err: error }, "Unhandled error during application startup");
  waLogger.flush();
  mcpLogger.flush();
  process.exit(1);
});
