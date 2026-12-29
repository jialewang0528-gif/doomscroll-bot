import { createMcpHandler, hostHeaderValidationResponse, originValidationResponse } from "@modelcontextprotocol/server";
import { config } from "../../../src/config.ts";
import { allowedHosts, isAuthorized } from "../../../src/mcp/auth.ts";
import { createServer } from "../../../src/mcp/server.ts";

export const maxDuration = 30;

const handler = createMcpHandler(createServer, {
  maxRequestBodySize: 256 * 1024,
  // Nothing here ever changes mid-connection, and an open stream would hold the function until it times out.
  maxSubscriptions: 0,
  onerror: () => console.error("mcp_request_rejected"),
});

async function respond(request: Request): Promise<Response> {
  if (!isAuthorized(request, config().MCP_KEY_SHA256)) return new Response(null, { status: 401 });
  const refused = hostHeaderValidationResponse(request, allowedHosts()) ?? originValidationResponse(request, ["claude.ai", "claude.com"]);
  if (refused) return refused;
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  return handler.fetch(request);
}

async function serve(request: Request): Promise<Response> {
  const response = await respond(request).catch(() => {
    console.error("mcp_route_failed");
    return new Response(null, { status: 500 });
  });
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}

// Every method is listed because Next answers the ones left out by itself, before the key is checked.
export { serve as GET, serve as HEAD, serve as POST, serve as PUT, serve as PATCH, serve as DELETE, serve as OPTIONS };
